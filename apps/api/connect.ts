import { randomBytes, createHash } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { encrypt } from '../../packages/security'
import { assign, shift } from '../../packages/ari-engine'
import { authorized, deny, local, managers } from './auth'
const token = () => randomBytes(32).toString('base64url')
const channel = z.enum(['Airbnb', 'Booking.com'])
const listing = z.object({
  name: z.string(),
  property: z.string(),
  room: z.string(),
  rate: z.string(),
  photo: z.url({ protocol: /^https$/ }).optional(),
  bookings: z
    .array(
      z.object({
        id: z.string(),
        guest: z.string(),
        start: z.iso.date(),
        end: z.iso.date(),
        amount: z.number(),
      }),
    )
    .default([]),
})
type Flow = {
  org: string
  user: string
  name: string
  expires: number
  verifier: string
  code?: string
  access?: string
  rooms?: z.infer<typeof listing>[]
}
const flows = new Map<string, Flow>()
const redirect = (process.env.APP_ORIGIN ?? 'http://localhost:3000') + '/api/oauth/callback'
function get(state: string, org: string, user: string) {
  const f = flows.get(state)
  if (!f || f.org !== org || f.user !== user || f.expires < Date.now())
    throw deny('Connection expired', 403)
  return f
}
export async function connect(app: FastifyInstance) {
  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string' },
    (_req, body, done) => done(null, body),
  )
  app.get('/oauth/start/:name', async (req, reply) =>
    authorized(
      req,
      async (tx, user) => {
        const name = channel.parse((req.params as { name: string }).name)
        for (const [k, v] of flows) if (v.expires < Date.now()) flows.delete(k)
        const state = token(),
          verifier = token()
        flows.set(state, { org: tx.org, user, name, expires: Date.now() + 600000, verifier })
        if (local)
          return reply
            .type('text/html')
            .send(
              `<link rel="icon" href="/mark.svg"><body style="font:16px system-ui;margin:12%;color:#182332"><small>CHAGER · LOCAL OAUTH SIMULATOR</small><h1>Connect ${name}</h1><p>Import sample listings and reservations into your development workspace.</p><form method="POST" action="/api/oauth/approve?state=${state}"><button style="background:#163f38;color:white;padding:14px;border:0;border-radius:10px">Allow access</button></form></body>`,
            )
        const url = new URL(z.url({ protocol: /^https$/ }).parse(process.env.OAUTH_AUTHORIZE_URL))
        url.search = new URLSearchParams({
          state,
          provider: name,
          response_type: 'code',
          redirect_uri: redirect,
          client_id: z.string().parse(process.env.OAUTH_CLIENT_ID),
          code_challenge_method: 'S256',
          code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        }).toString()
        return reply.redirect(url.href)
      },
      managers,
    ),
  )
  app.post('/oauth/approve', async (req, reply) =>
    authorized(
      req,
      async (tx, user) => {
        if (!local) throw deny()
        const { state } = z.object({ state: z.string() }).parse(req.query)
        const f = get(state, tx.org, user)
        f.code = token()
        return reply.redirect('/api/oauth/callback?state=' + state + '&code=' + f.code, 303)
      },
      managers,
    ),
  )
  app.get('/oauth/callback', async (req, reply) =>
    authorized(
      req,
      async (tx, user) => {
        const { state, code } = z.object({ state: z.string(), code: z.string() }).parse(req.query)
        const f = get(state, tx.org, user)
        if (f.access) throw deny()
        if (local) {
          if (f.code !== code) throw deny()
          f.access = token()
          const rooms = await tx.rows<{ name: string; property: string; room: string; rate: string }>(
            `select p.name||' · '||t.name name,p.id property,t.id room,r.id rate from unit_types t join properties p on t.property_id=p.id join rate_plans r on r.unit_type_id=t.id where r.is_default order by p.name,t.name`,
          )
          f.rooms = rooms.map((r) => ({ ...r, bookings: [] }))
        } else {
          const res = await fetch(z.url({ protocol: /^https$/ }).parse(process.env.OAUTH_TOKEN_URL), {
            method: 'POST',
            body: new URLSearchParams({
              grant_type: 'authorization_code',
              code,
              redirect_uri: redirect,
              client_id: z.string().parse(process.env.OAUTH_CLIENT_ID),
              client_secret: z.string().parse(process.env.OAUTH_CLIENT_SECRET),
              code_verifier: f.verifier,
            }),
            signal: AbortSignal.timeout(8000),
          })
          if (!res.ok) throw deny('OAuth exchange failed', 502)
          f.access = z.object({ access_token: z.string() }).parse(await res.json()).access_token
          const response = await fetch(
            z.url({ protocol: /^https$/ }).parse(process.env.OAUTH_LISTINGS_URL),
            { headers: { Authorization: 'Bearer ' + f.access }, signal: AbortSignal.timeout(8000) },
          )
          if (!response.ok) throw deny('Listing import failed', 502)
          f.rooms = z.array(listing).parse(await response.json())
        }
        return reply.type('text/html').send(
          `<link rel="icon" href="/mark.svg"><p>Connected. Return to Chager.</p><script>window.opener?.postMessage({chager:'${z
            .string()
            .regex(/^[a-zA-Z0-9_-]+$/)
            .parse(state)}'},location.origin);window.close()</script>`,
        )
      },
      managers,
    ),
  )
  app.get('/oauth/review/:state', async (req) =>
    authorized(
      req,
      async (tx, user) => {
        const f = get((req.params as { state: string }).state, tx.org, user)
        const options = await tx.rows<{ name: string; id: string }>(
          "select p.name||' · '||t.name name,t.id from unit_types t join properties p on t.property_id=p.id",
        )
        return {
          name: f.name,
          rooms: f.rooms?.map((r) => ({
            name: r.name,
            photo: r.photo,
            matched: options.find((o) => o.name === r.name)?.id,
            count: r.bookings.length,
          })),
        }
      },
      managers,
    ),
  )
  app.post('/oauth/finish', async (req) =>
    authorized(
      req,
      async (tx, user) => {
        const { state, matches } = z
          .object({ state: z.string(), matches: z.array(z.uuid()) })
          .parse(req.body)
        const f = get(state, tx.org, user)
        if (
          !f.rooms?.length ||
          !f.access ||
          matches.length !== f.rooms.length ||
          new Set(matches).size !== matches.length
        )
          throw deny('Check listing matches', 409)
        const enc = await encrypt({ apiKey: f.access }, tx.org + ':' + f.name)
        const { id } = await tx.one<{ id: string }>(
          `insert into channel_connections(channel_code,provider_code,encrypted_credentials,kms_key_id) values($1,$2,$3,$4) on conflict(organization_id,channel_code) do update set encrypted_credentials=$3,kms_key_id=$4,provider_code=$2,status='active' returning id`,
          [f.name, local ? 'mock' : 'channex', enc, enc.keyId],
        )
        await tx.rows('delete from channel_mappings where channel_connection_id=$1', [id])
        for (const [i, r] of f.rooms.entries()) {
          const type = matches[i]
          const p = await tx.one<{ id: string; property: string }>(
            'select r.id,t.property_id property from rate_plans r join unit_types t on t.id=r.unit_type_id where r.unit_type_id=$1 and r.is_default',
            [type],
          )
          await tx.rows(
            'insert into channel_mappings(channel_connection_id,unit_type_id,rate_plan_id,external_property_id,external_room_id,external_rate_id) values($1,$2,$3,$4,$5,$6)',
            [id, type, p.id, r.property, r.room, r.rate],
          )
          if (r.photo)
            await tx.rows(
              'update properties set photos=photos||jsonb_build_array($1::text) where id=$2',
              [r.photo, p.property],
            )
          for (const booking of r.bookings) {
            if (
              (
                await tx.rows(
                  'select id from reservations where channel_code=$1 and external_reservation_id=$2',
                  [f.name, booking.id],
                )
              ).length
            )
              continue
            const result = await assign(tx, {
              ...booking,
              type,
              plan: p.id,
              external: booking.id,
              status: 'confirmed',
              channel: f.name,
            })
            if (!result) throw deny('Resolve conflicting booking for ' + r.name, 409)
          }
          const today = new Date().toISOString().slice(0, 10)
          await tx.rows(
            "insert into ari_outbox(unit_type_id,start_date,end_date,reason) values($1,$2,$3,'launch')",
            [type, today, shift(today, 364)],
          )
        }
        await tx.rows("insert into audit_events(actor,action,detail) values($1,'connect',$2)", [
          user,
          { name: f.name },
        ])
        flows.delete(state)
        return { ok: true }
      },
      managers,
    ),
  )
}
