import { randomBytes, createHash } from 'node:crypto'
import type { FastifyInstance, FastifyReply } from 'fastify'
import { z } from 'zod'
import { outbound } from '../../packages/adapters/http'
import {
  assign,
  enqueue,
  horizon,
  localToday,
  overbook,
  shift,
  type Booking,
} from '../../packages/ari-engine'
import { audit } from '../../packages/audit'
import { cache, peek, put, take } from '../../packages/cache'
import type { Tx } from '../../packages/db'
import { decrypt, encrypt, secret, sign, verify, type Envelope } from '../../packages/security'
import { authorized, deny, local, managers } from './auth'
import { requireBilling } from './billing'
const token = () => randomBytes(32).toString('base64url')
const opaque = z.string().regex(/^[\w-]{20,100}$/)
const lifetime = 600
const channel = z.enum(['Airbnb', 'Booking.com'])
const listing = z.object({
  name: z.string(),
  property: z.string(),
  room: z.string(),
  rate: z.string(),
  currency: z.string().length(3).optional(),
  occupancy: z.number().int().positive().optional(),
  photo: z.url({ protocol: /^https$/ }).optional(),
  bookings: z
    .array(
      z.object({
        id: z.string(),
        guest: z.string(),
        start: z.iso.date(),
        end: z.iso.date(),
        amount: z.number(),
        currency: z.string().length(3).optional(),
      }),
    )
    .default([]),
})
export type Listing = z.infer<typeof listing>
const flow = z.object({ org: z.uuid(), user: z.string(), name: channel, verifier: z.string() })
const review = z.object({
  org: z.uuid(),
  user: z.string(),
  name: channel,
  access: z.object({ keyId: z.string(), wrapped: z.string(), blob: z.string() }),
  rooms: z.array(listing),
})
const stateKey = (state: string) => 'oauth:state:' + state
const reviewKey = (id: string) => 'oauth:review:' + id
const redirect = () => (process.env.APP_ORIGIN ?? 'http://localhost:3000') + '/api/oauth/callback'
const expired = () => deny('Connection expired', 403)
/** Checks a held flow against the person using it, so a leaked reference is worthless to anyone else. */
function own<T extends { org: string; user: string }>(
  schema: z.ZodType<T>,
  value: unknown,
  org: string,
  user: string,
) {
  const held = schema.safeParse(value).data
  if (!held || held.org !== org || held.user !== user) throw expired()
  return held
}
const simulated = (state: string) => sign(secret('SESSION_KEY'), 'oauth-simulator:' + state)
function page(reply: FastifyReply, body: string, script = '') {
  const nonce = randomBytes(16).toString('base64')
  return reply
    .type('text/html')
    .header(
      'Content-Security-Policy',
      `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
    )
    .send(
      `<!doctype html><link rel="icon" href="/mark.svg">${body}${script ? `<script nonce="${nonce}">${script}</script>` : ''}`,
    )
}
/** Rejects a match that would publish the wrong money, the wrong capacity, or two rates to one listing. */
export async function validateMatches(tx: Tx, rooms: Listing[], matches: string[]) {
  if (!rooms.length || matches.length !== rooms.length) throw deny('Check listing matches', 409)
  const destinations = rooms.map((r) => JSON.stringify([r.property, r.room, r.rate]))
  if (new Set(matches).size !== matches.length || new Set(destinations).size !== destinations.length)
    throw deny('Each listing needs its own room type', 409)
  const { currency } = await tx.one<{ currency: string }>(
    'select default_currency currency from organizations',
  )
  for (const [i, r] of rooms.entries()) {
    const type = await tx.one<{ max: number }>('select max_occupancy max from unit_types where id=$1', [
      matches[i],
    ])
    if (r.currency && r.currency !== currency)
      throw deny(`${r.name} sells in ${r.currency}, but this workspace uses ${currency}`, 409)
    if (r.occupancy && r.occupancy !== type.max)
      throw deny(`${r.name} sleeps ${r.occupancy}, but the matched room type sleeps ${type.max}`, 409)
  }
}
/** Points a connection at its new destinations. Markups and fees on a mapping that survives are untouched. */
export async function remap(tx: Tx, connection: string, rooms: Listing[], matches: string[]) {
  await validateMatches(tx, rooms, matches)
  await tx.rows('update channel_mappings set sync_enabled=false where channel_connection_id=$1', [
    connection,
  ])
  for (const [i, r] of rooms.entries())
    await tx.one(
      `insert into channel_mappings(channel_connection_id,unit_type_id,rate_plan_id,external_property_id,external_room_id,external_rate_id)
       select $1,p.unit_type_id,p.id,$3,$4,$5 from rate_plans p where p.unit_type_id=$2 and p.is_default
       on conflict(channel_connection_id,unit_type_id,rate_plan_id) do update set external_property_id=excluded.external_property_id,
         external_room_id=excluded.external_room_id,external_rate_id=excluded.external_rate_id,sync_enabled=true returning id`,
      [connection, matches[i], r.property, r.room, r.rate],
    )
}
export async function connect(app: FastifyInstance) {
  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string' },
    (_req, body, done) => done(null, body),
  )
  app.get('/oauth/start/:name', async (req, reply) => {
    const { name } = z.object({ name: channel }).parse(req.params)
    const state = token(),
      verifier = token()
    const held = await authorized(
      req,
      async (tx, user) => {
        await requireBilling(tx)
        return { org: tx.org, user, name, verifier }
      },
      managers,
    )
    await put(stateKey(state), held, lifetime)
    if (local())
      return page(
        reply,
        `<body style="font:16px system-ui;margin:12%;color:#182332"><small>Guestfrom</small><h1>Connect ${name}</h1><p>This adds sample listings and reservations. Your ${name} account is not contacted.</p><form method="POST" action="/api/oauth/approve?state=${state}"><button style="background:#163f38;color:white;padding:14px;border:0;border-radius:10px">Allow access</button></form></body>`,
      )
    const url = new URL(z.url({ protocol: /^https$/ }).parse(process.env.OAUTH_AUTHORIZE_URL))
    url.search = new URLSearchParams({
      state,
      provider: name,
      response_type: 'code',
      redirect_uri: redirect(),
      client_id: z.string().parse(process.env.OAUTH_CLIENT_ID),
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    }).toString()
    return reply.redirect(url.href)
  })
  app.post('/oauth/approve', async (req, reply) => {
    if (!local()) throw deny()
    const { state } = z.object({ state: opaque }).parse(req.query)
    return reply.redirect('/api/oauth/callback?state=' + state + '&code=' + simulated(state), 303)
  })
  /**
   * A strict cookie does not travel on the provider's redirect, so this page proves nothing by itself.
   * It hands the code to a same-site request, which does carry the session.
   */
  app.get('/oauth/callback', async (req, reply) => {
    const query = z.object({ state: opaque, code: z.string().min(1).max(4000) }).parse(req.query)
    const body = JSON.stringify(query).replaceAll('<', '\\u003c')
    return page(
      reply,
      '<p id="status">Connecting…</p>',
      `fetch('/api/oauth/complete',{method:'POST',headers:{'Content-Type':'application/json','x-guestfrom':'1'},body:${JSON.stringify(body)}})
        .then(async r=>{const v=await r.json();if(!r.ok)throw Error(v.error);window.opener?.postMessage({guestfrom:v.review},location.origin);
        document.getElementById('status').textContent='Connected. Return to Guestfrom.';window.close()})
        .catch(e=>{document.getElementById('status').textContent=e.message||'Connection failed'})`,
    )
  })
  app.post('/oauth/complete', async (req) => {
    const { state, code } = z
      .object({ state: opaque, code: z.string().min(1).max(4000) })
      .parse(req.body)
    const who = await authorized(req, async (tx, user) => ({ org: tx.org, user }), managers)
    // Consumed before anything else happens, so a replayed or raced callback finds nothing.
    const held = own(flow, await take(stateKey(state)), who.org, who.user)
    let access: string, rooms: Listing[]
    if (local()) {
      if (!verify(secret('SESSION_KEY'), 'oauth-simulator:' + state, code)) throw expired()
      access = token()
      const own = await authorized(req, (tx) =>
        tx.rows<{ name: string; property: string; room: string; rate: string; occupancy: number }>(
          `select p.name||' · '||t.name name,p.id property,t.id room,r.id rate,t.max_occupancy occupancy from unit_types t join properties p on t.property_id=p.id join rate_plans r on r.unit_type_id=t.id where r.is_default order by p.name,t.name`,
        ),
      )
      rooms = own.map((r) => ({ ...r, bookings: [] }))
    } else {
      const res = await outbound(
        z.url({ protocol: /^https$/ }).parse(process.env.OAUTH_TOKEN_URL),
        {
          method: 'POST',
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            code,
            redirect_uri: redirect(),
            client_id: z.string().parse(process.env.OAUTH_CLIENT_ID),
            client_secret: z.string().parse(process.env.OAUTH_CLIENT_SECRET),
            code_verifier: held.verifier,
          }),
        },
        8000,
      )
      if (!res.ok) throw deny('The channel did not accept the connection. Try again.', 409)
      access = z.object({ access_token: z.string() }).parse(await res.json()).access_token
      const response = await outbound(
        z.url({ protocol: /^https$/ }).parse(process.env.OAUTH_LISTINGS_URL),
        { headers: { Authorization: 'Bearer ' + access } },
        8000,
      )
      if (!response.ok) throw deny('Listing import failed', 409)
      rooms = z.array(listing).parse(await response.json())
    }
    const id = token()
    const sealed = await encrypt({ apiKey: access }, who.org + ':' + held.name)
    await put(reviewKey(id), { ...who, name: held.name, access: sealed, rooms }, lifetime)
    return { review: id }
  })
  app.get('/oauth/review/:id', async (req) => {
    const { id } = z.object({ id: opaque }).parse(req.params)
    const held = await peek(reviewKey(id))
    return authorized(
      req,
      async (tx, user) => {
        const r = own(review, held, tx.org, user)
        const options = await tx.rows<{ name: string; id: string }>(
          "select p.name||' · '||t.name name,t.id from unit_types t join properties p on t.property_id=p.id",
        )
        return {
          name: r.name,
          rooms: r.rooms.map((room) => ({
            name: room.name,
            photo: room.photo,
            currency: room.currency,
            occupancy: room.occupancy,
            matched: options.find((o) => o.name === room.name)?.id,
            count: room.bookings.length,
          })),
        }
      },
      managers,
    )
  })
  app.post('/oauth/finish', async (req) => {
    const { state: id, matches } = z
      .object({ state: opaque, matches: z.array(z.uuid()) })
      .parse(req.body)
    const who = await authorized(req, async (tx, user) => ({ org: tx.org, user }), managers)
    const left = await cache().ttl(reviewKey(id))
    const held = own(review, await take(reviewKey(id)), who.org, who.user)
    const access: Envelope = held.access
    // Proves the stored credential opens under this tenant before it replaces a working one.
    await decrypt(access, who.org + ':' + held.name)
    try {
      return await authorized(
        req,
        async (tx, user, _role, from) => {
          await requireBilling(tx)
          const { id: connection } = await tx.one<{ id: string }>(
            `insert into channel_connections(channel_code,provider_code,encrypted_credentials,kms_key_id) values($1,$2,$3,$4) on conflict(organization_id,channel_code) do update set encrypted_credentials=$3,kms_key_id=$4,provider_code=$2,status='active',last_error=null returning id`,
            [held.name, local() ? 'mock' : 'channex', access, access.keyId],
          )
          await remap(tx, connection, held.rooms, matches)
          for (const [i, r] of held.rooms.entries()) {
            const type = matches[i]
            if (r.photo)
              await tx.rows(
                `update properties set photos=photos||jsonb_build_array($1::text) where id=(select property_id from unit_types where id=$2) and not photos ? $1`,
                [r.photo, type],
              )
            await importStays(tx, held.name, type, r)
            const today = await localToday(tx, type)
            await enqueue(tx, type, today, shift(today, horizon), 'launch')
          }
          await audit(tx, {
            ...from,
            actor: user,
            action: 'connect',
            target: connection,
            after: { channel: held.name, listings: held.rooms.length },
          })
          return { ok: true }
        },
        managers,
      )
    } catch (error) {
      // Nothing was saved, so let the person correct the match without starting over.
      if (left > 0) await cache().set(reviewKey(id), JSON.stringify(held), 'EX', left, 'NX')
      throw error
    }
  })
}
async function importStays(tx: Tx, name: string, type: string, r: Listing) {
  const { plan } = await tx.one<{ plan: string }>(
    'select id plan from rate_plans where unit_type_id=$1 and is_default',
    [type],
  )
  for (const b of r.bookings) {
    const [known] = await tx.rows(
      'select id from reservations where channel_code=$1 and external_reservation_id=$2',
      [name, b.id],
    )
    if (known) continue
    const stay: Booking = {
      type,
      plan,
      start: b.start,
      end: b.end,
      guest: b.guest,
      amount: b.amount,
      currency: b.currency ?? r.currency,
      external: b.id,
      status: 'confirmed',
      channel: name,
    }
    if (!(await assign(tx, stay))) await overbook(tx, stay)
  }
}
