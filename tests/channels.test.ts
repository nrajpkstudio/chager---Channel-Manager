import { afterEach, expect, it, vi } from 'vitest'
import Fastify from 'fastify'
import { randomBytes, randomUUID } from 'node:crypto'
import { client } from './client'
import { fixture } from './fixture'
import { link, receive, saved, stay } from './channel'
import { tenant } from '../packages/db'
import { cache } from '../packages/cache'
import { hookKey, hookToken, sign } from '../packages/security'
import { Channex, MockOTA, normalize } from '../packages/adapters'
import { backoff, RemoteError, retryAfter } from '../packages/adapters/http'
import { assign, enqueue, shift } from '../packages/ari-engine'
import { mutate } from '../apps/api/operations'
import { remap, type Listing } from '../apps/api/connect'
import { verifyHook } from '../apps/api/hooks'
import { claim, dispatch } from '../apps/worker/sync'
import { reconcile, sendMessages } from '../apps/worker/inbox'

afterEach(() => vi.unstubAllEnvs())
/** Queues one change and takes it exactly as the worker's poll does. */
async function batch(org: string, type: string, start = '2031-01-01', end = '2031-01-03') {
  return tenant(org, async (tx) => {
    await enqueue(tx, type, start, end, 'overbooked')
    return take(tx)
  })
}
async function take(tx: Parameters<typeof claim>[0]) {
  await tx.rows("update ari_outbox set created_at=now()-interval '5 seconds' where status='pending'")
  const [b] = await claim(tx)
  await tx.rows(
    "update ari_outbox set status='processing',processed_at=now(),job_id=$1 where id=any($2::uuid[])",
    [b.ids[0], b.ids],
  )
  return b
}
const outcome = (org: string) =>
  tenant(org, async (tx) => ({
    outbox: (await tx.rows<{ status: string }>('select status from ari_outbox order by created_at')).map(
      (r) => r.status,
    ),
    deliveries: await tx.rows<{ id: string; room: string | null; status: string; attempts: number }>(
      'select id,external_room_id room,status,attempts from ari_deliveries order by created_at,external_room_id',
    ),
  }))
class Flaky extends MockOTA {
  failures: (RemoteError | undefined)[] = []
  pushed: string[] = []
  constructor(private room: string) {
    super()
  }
  async pushARI(...[c, d, id]: Parameters<MockOTA['pushARI']>) {
    if (d[0].externalRoomId === this.room) {
      const failure = this.failures.shift()
      if (failure) throw failure
    }
    this.pushed.push(d[0].externalRoomId)
    await super.pushARI(c, d, id)
  }
}
it('P28 a change with nowhere to go is unmapped or disabled, never completed', async () => {
  const f = await fixture()
  try {
    await dispatch(f.org, await batch(f.org, f.type), {}, { last: false, attempt: 0 })
    expect(await outcome(f.org)).toMatchObject({
      outbox: ['unmapped'],
      deliveries: [{ status: 'unmapped' }],
    })
    await link(f)
    await tenant(f.org, (tx) => tx.rows('update channel_mappings set sync_enabled=false'))
    await dispatch(f.org, await batch(f.org, f.type), {}, { last: false, attempt: 0 })
    expect(await outcome(f.org)).toMatchObject({
      outbox: ['unmapped', 'disabled'],
      deliveries: [{ status: 'unmapped' }, { status: 'disabled', room: 'suite' }],
    })
  } finally {
    await f.cleanup()
  }
})
it('P30 retrying a failed channel never pushes the one that already succeeded', async () => {
  const f = await fixture()
  const mock = new Flaky('b-room')
  try {
    await link(f, 'Airbnb', 'mock', 'a-room')
    await link(f, 'Booking.com', 'mock', 'b-room')
    mock.failures = [new RemoteError(503), new RemoteError(429, 30000)]
    const b = await batch(f.org, f.type)
    await expect(dispatch(f.org, b, { mock }, { last: false, attempt: 0 })).rejects.toMatchObject({
      status: 503,
    })
    expect(await outcome(f.org)).toMatchObject({
      outbox: ['processing'],
      deliveries: [
        { room: 'a-room', status: 'delivered', attempts: 1 },
        { room: 'b-room', status: 'queued', attempts: 1 },
      ],
    })
    await expect(dispatch(f.org, b, { mock }, { last: false, attempt: 1 })).rejects.toMatchObject({
      retryAfter: 30000,
    })
    await dispatch(f.org, b, { mock }, { last: false, attempt: 2 })
    expect(mock.pushed).toEqual(['a-room', 'b-room'])
    expect((await outcome(f.org)).outbox).toEqual(['completed'])
    // A crash after delivery but before the batch closed replays harmlessly.
    await tenant(f.org, (tx) => tx.rows("update ari_outbox set status='processing'"))
    await dispatch(f.org, b, { mock }, { last: false, attempt: 3 })
    expect(mock.pushed).toEqual(['a-room', 'b-room'])
  } finally {
    await f.cleanup()
  }
})
it('P33 a rejected destination fails alone and can be retried or quarantined by itself', async () => {
  const f = await fixture()
  const mock = new Flaky('b-room')
  const act = (command: object) => tenant(f.org, (tx) => mutate(tx, 'boss', 'owner', command))
  try {
    await link(f, 'Airbnb', 'mock', 'a-room')
    await link(f, 'Booking.com', 'mock', 'b-room')
    mock.failures = [new RemoteError(422), new RemoteError(422)]
    await dispatch(f.org, await batch(f.org, f.type), { mock }, { last: false, attempt: 0 })
    const first = await outcome(f.org)
    expect(first).toMatchObject({
      outbox: ['failed'],
      deliveries: [{ status: 'delivered' }, { status: 'failed' }],
    })
    const failed = first.deliveries[1].id
    mock.pushed = []
    mock.failures = []
    await act({ action: 'delivery_retry', id: failed })
    await dispatch(f.org, await tenant(f.org, take), { mock }, { last: false, attempt: 0 })
    expect(mock.pushed).toEqual(['b-room'])
    // The failure stays on record but no longer counts as open.
    expect((await outcome(f.org)).outbox).toEqual(['superseded', 'completed'])
    expect(
      await tenant(f.org, (tx) =>
        tx.one('select status,resolved_at is not null done from ari_deliveries where id=$1', [failed]),
      ),
    ).toEqual({ status: 'failed', done: true })
    mock.failures = [new RemoteError(422)]
    await dispatch(
      f.org,
      await batch(f.org, f.type, '2031-05-01', '2031-05-02'),
      { mock },
      { last: false, attempt: 0 },
    )
    const next = (await outcome(f.org)).deliveries.find((d) => d.status === 'failed' && d.id !== failed)!
    await act({ action: 'delivery_quarantine', id: next.id })
    expect((await outcome(f.org)).outbox.at(-1)).toBe('superseded')
    await expect(act({ action: 'delivery_quarantine', id: next.id })).rejects.toMatchObject({
      statusCode: 404,
    })
  } finally {
    await f.cleanup()
  }
})
it('P31 waits at least as long as the provider asks and spreads retries out', () => {
  expect(retryAfter('7')).toBe(7000)
  expect(retryAfter('Wed, 01 Jan 2031 00:00:10 GMT', Date.parse('2031-01-01T00:00:00Z'))).toBe(10000)
  expect(retryAfter('999999')).toBe(3600000)
  expect(retryAfter('soon')).toBeUndefined()
  expect(backoff(1, undefined, () => 0)).toBe(1000)
  expect(backoff(1, undefined, () => 0.999)).toBe(2998)
  expect(backoff(4, undefined, () => 0.5)).toBe(120000)
  expect(backoff(9, undefined, () => 0.5)).toBe(120000)
  expect(backoff(1, new RemoteError(429, 60000), () => 0)).toBe(60000)
  expect(new Set(Array.from({ length: 50 }, () => backoff(3))).size).toBeGreaterThan(20)
})
it('P34 P29 logs every HTTP call of a push with its own status, latency, attempt and correlation ID', async () => {
  const f = await fixture(2),
    server = Fastify(),
    seen: string[] = []
  server.post('/*', async (req, reply) => {
    seen.push(String(req.headers['x-correlation-id']))
    if (req.url === '/restrictions' && seen.length < 3)
      return reply.code(429).header('retry-after', '9').send({ error: 'slow down' })
    return { data: [] }
  })
  try {
    const channex = new Channex(await server.listen({ port: 0, host: '127.0.0.1' }))
    await link(f, 'Airbnb', 'channex')
    // Channex keeps 500 nights, so these have to be near.
    const near = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10)
    const b = await batch(f.org, f.type, near, shift(near, 2))
    await expect(dispatch(f.org, b, { channex }, { last: false, attempt: 0 })).rejects.toMatchObject({
      status: 429,
      retryAfter: 9000,
    })
    await dispatch(f.org, b, { channex }, { last: false, attempt: 1 })
    const logs = await tenant(f.org, (tx) =>
      tx.rows<{ correlation_id: string; latency_ms: number }>(
        "select method,path,http_status,retry_count,latency_ms,correlation_id from sync_audit_logs where direction='outbound_ari' order by created_at,path",
      ),
    )
    expect(logs).toMatchObject([
      { method: 'POST', path: '/availability', http_status: 200, retry_count: 0 },
      { method: 'POST', path: '/restrictions', http_status: 429, retry_count: 0 },
      { method: 'POST', path: '/availability', http_status: 200, retry_count: 1 },
      { method: 'POST', path: '/restrictions', http_status: 200, retry_count: 1 },
    ])
    expect(new Set(logs.map((l) => l.correlation_id))).toEqual(new Set(seen))
    expect(logs.every((l) => l.latency_ms >= 0)).toBe(true)
  } finally {
    await server.close()
    await f.cleanup()
  }
})
it('P35 P36 publishes the single-door limit and closes overbooked nights on every channel', async () => {
  const f = await fixture(2),
    mock = new MockOTA()
  try {
    await link(f, 'Airbnb', 'mock', 'suite')
    await link(f, 'Booking.com', 'mock', 'other')
    await tenant(f.org, async (tx) => {
      const base = {
        type: f.type,
        guest: 'Jo',
        channel: 'Direct',
        amount: 1,
        status: 'confirmed' as const,
      }
      await assign(tx, { ...base, unit: f.rooms[0], start: '2031-01-01', end: '2031-01-02' })
      await assign(tx, { ...base, unit: f.rooms[1], start: '2031-01-02', end: '2031-01-03' })
      await tx.rows('delete from ari_outbox')
    })
    const push = async () => {
      mock.pushes.clear()
      await dispatch(f.org, await tenant(f.org, take), { mock }, { last: false, attempt: 0 })
      return [...mock.pushes.values()].map((d) =>
        d.filter((v) => v.startDate >= '2031-01-01').map((v) => [v.availability, v.maxStay]),
      )
    }
    await tenant(f.org, (tx) => enqueue(tx, f.type, '2031-01-01', '2031-01-03', 'overbooked'))
    expect(await push()).toEqual([
      [
        [1, 1],
        [1, 365],
      ],
      [
        [1, 1],
        [1, 365],
      ],
    ])
    await receive(f.org, [stay('late', '2031-01-01', '2031-01-03')])
    expect((await push()).map((d) => d.map(([n]) => n))).toEqual([
      [0, 0],
      [0, 0],
    ])
  } finally {
    await f.cleanup()
  }
})
it('P25 accepts only a fresh signature over the time and body, or the Channex token with a fresh send time', () => {
  const secret = () => randomBytes(32).toString('base64')
  vi.stubEnv('WEBHOOK_SECRET', secret())
  const org = randomUUID(),
    now = Date.parse('2031-01-01T00:00:00Z'),
    raw = '{"event":"booking","timestamp":"2031-01-01T00:01:00.000000"}'
  const signed = (time: number, body = raw) => ({
    'x-timestamp': String(time / 1000),
    'x-signature': sign(hookKey(org, 'channex'), time / 1000 + '.' + body),
  })
  const ok = (headers: Record<string, string>, body = raw, provider = 'channex') =>
    verifyHook(org, provider, body, headers, now)
  expect(ok(signed(now))).toBe(true)
  expect(ok(signed(now - 300000))).toBe(true)
  expect(ok(signed(now - 301000))).toBe(false)
  expect(ok(signed(now + 301000))).toBe(false)
  expect(ok(signed(now), raw + ' ')).toBe(false)
  expect(ok({ ...signed(now - 600000), 'x-timestamp': String(now / 1000) })).toBe(false)
  expect(ok({ 'x-signature': sign(hookKey(org, 'channex'), raw) })).toBe(false)
  const token = { 'x-channex-token': hookToken(org, 'channex') }
  expect(ok(token)).toBe(true)
  // Channex retries for a day, so its token stays good that long, but never for a time still to come.
  expect(ok(token, raw.replace('2031-01-01T00:01', '2030-12-31T00:01'))).toBe(true)
  expect(ok(token, raw.replace('2031-01-01T00:01', '2030-12-30T00:01'))).toBe(false)
  expect(ok(token, raw.replace('00:01', '00:09'))).toBe(false)
  expect(ok(token, '{"event":"booking"}')).toBe(false)
  expect(ok({ 'x-channex-token': hookToken(randomUUID(), 'channex') })).toBe(false)
  expect(ok(token, raw, 'mock')).toBe(false)
  // Rotation: the provider can move to the new secret at its own pace.
  const old = signed(now)
  vi.stubEnv('WEBHOOK_SECRET_PREVIOUS', process.env.WEBHOOK_SECRET)
  vi.stubEnv('WEBHOOK_SECRET', secret())
  expect(ok(old)).toBe(true)
  vi.stubEnv('WEBHOOK_SECRET_PREVIOUS', undefined)
  expect(ok(old)).toBe(false)
})
it('P26 an older revision can never overwrite a newer one or revive a cancelled stay', async () => {
  const f = await fixture()
  const at = (revision: number, end: string, status = 'modified') =>
    receive(f.org, [stay('r1', '2031-01-01', end, { status, revision })])
  try {
    await link(f)
    await at(1, '2031-01-02', 'confirmed')
    await at(3, '2031-01-04')
    expect(await at(2, '2031-01-09')).toEqual({ status: 'processed', error_message: 'stale_revision' })
    expect(await saved(f.org, 'r1')).toMatchObject({ end: '2031-01-04', status: 'confirmed' })
    // The same revision under a new event ID changes nothing, and neither does one with no revision at all.
    expect(await at(3, '2031-01-08')).toMatchObject({ error_message: 'stale_revision' })
    expect(await receive(f.org, [stay('r1', '2031-01-01', '2031-01-07')])).toMatchObject({
      error_message: 'stale_revision',
    })
    await at(4, '2031-01-04', 'cancelled')
    expect(await at(3, '2031-01-04')).toMatchObject({ error_message: 'stale_revision' })
    expect(await saved(f.org, 'r1')).toMatchObject({ status: 'cancelled' })
    await at(5, '2031-01-05')
    expect(await saved(f.org, 'r1')).toMatchObject({ status: 'confirmed', end: '2031-01-05' })
  } finally {
    await f.cleanup()
  }
})
it('P26 orders by update time, remembers an early cancellation and releases dropped rooms', async () => {
  const f = await fixture(2)
  const at = (minute: number, status: string, id = 't1') =>
    receive(f.org, [
      stay(id, '2031-01-01', '2031-01-02', { status, updatedAt: `2030-12-01T00:0${minute}:00.000Z` }),
    ])
  try {
    await link(f)
    // The cancellation overtakes the booking it cancels.
    await at(5, 'cancelled')
    expect(await at(1, 'confirmed')).toMatchObject({ error_message: 'stale_revision' })
    expect(await saved(f.org, 't1')).toMatchObject({ status: 'cancelled', unit: null })
    // Without any ordering facts, a cancellation is still final.
    await receive(f.org, [stay('plain', '2031-02-01', '2031-02-02')])
    await receive(f.org, [stay('plain', '2031-02-01', '2031-02-02', { status: 'cancelled' })])
    await receive(f.org, [stay('plain', '2031-02-01', '2031-02-02')])
    expect(await saved(f.org, 'plain')).toMatchObject({ status: 'cancelled' })
    const room = (id: string, revision: number) =>
      stay(id, '2031-03-01', '2031-03-02', { group: 'g', revision })
    await receive(f.org, [room('g', 1), room('g-1', 1)])
    await receive(f.org, [room('g', 2)])
    expect(await saved(f.org, 'g')).toMatchObject({ status: 'confirmed' })
    expect(await saved(f.org, 'g-1')).toMatchObject({ status: 'cancelled' })
  } finally {
    await f.cleanup()
  }
  const channex = normalize({
    id: 'rev',
    booking_id: 'b',
    property_id: 'p',
    ota_name: 'Airbnb',
    currency: 'USD',
    status: 'new',
    inserted_at: '2030-12-01T10:00:00.123456',
    customer: { name: 'Ada' },
    rooms: [
      {
        room_type_id: 'u',
        checkin_date: '2031-01-01',
        checkout_date: '2031-01-02',
        amount: '9',
        occupancy: { adults: 1 },
      },
    ],
  })
  expect(channex[0]).toMatchObject({ updatedAt: '2030-12-01T10:00:00.123Z', group: 'b' })
})
it('P33 a failed webhook can be retried or set aside on its own', async () => {
  const f = await fixture()
  const act = (command: object) => tenant(f.org, (tx) => mutate(tx, 'boss', 'owner', command))
  try {
    expect(await receive(f.org, [stay('x', '2031-01-01', '2031-01-02')])).toMatchObject({
      status: 'failed',
    })
    expect(await receive(f.org, [stay('y', '2031-02-01', '2031-02-02')])).toMatchObject({
      status: 'failed',
    })
    const [x, y] = await tenant(f.org, (tx) =>
      tx.rows<{ id: string }>('select id from webhook_inbox order by created_at'),
    )
    await link(f)
    await act({ action: 'webhook_quarantine', id: y.id })
    await act({ action: 'webhook_retry', id: x.id })
    // Asking for a full sync must not quietly retry what someone set aside.
    await act({ action: 'sync' })
    const { processInbox } = await import('../apps/worker/inbox')
    while (await processInbox(f.org)) continue
    expect(
      await tenant(f.org, (tx) => tx.rows('select status from webhook_inbox order by created_at')),
    ).toEqual([{ status: 'processed' }, { status: 'quarantined' }])
  } finally {
    await f.cleanup()
  }
})
it('P22 connection state is one-use, short-lived, bound to its person and shared by every instance', async () => {
  const f = await fixture(),
    c = await client(f.org, { owner: 'owner', admin: 'admin' })
  const { buildApi } = await import('../apps/api/server')
  const second = buildApi()
  vi.stubEnv('OAUTH_AUTHORIZE_URL', 'https://broker.example/authorize')
  vi.stubEnv('OAUTH_CLIENT_ID', 'client')
  try {
    const start = async () => {
      const res = await c.get('owner', '/oauth/start/Airbnb')
      expect(res.statusCode).toBe(302)
      const url = new URL(String(res.headers.location))
      expect(url.searchParams.get('code_challenge_method')).toBe('S256')
      return url.searchParams.get('state')!
    }
    const state = await start()
    const ttl = await cache().ttl('oauth:state:' + state)
    expect(ttl).toBeGreaterThan(590)
    expect(ttl).toBeLessThanOrEqual(600)
    // The verifier never leaves the server.
    const held = JSON.parse((await cache().get('oauth:state:' + state))!)
    expect(held.verifier).toHaveLength(43)
    const complete = (app: typeof second, user: string, s: string) =>
      app.inject({
        method: 'POST',
        url: '/oauth/complete',
        payload: { state: s, code: 'abc' },
        headers: { 'x-guestfrom': '1', authorization: 'Bearer ' + c.tokens[user] },
      })
    // No token endpoint is configured, so the winner fails later; everyone else finds the state already gone.
    const raced = await Promise.all(
      [c.app, second, c.app, second].map((app) => complete(app, 'owner', state)),
    )
    expect(raced.filter((r) => r.statusCode === 403)).toHaveLength(3)
    expect((await complete(second, 'admin', await start())).statusCode).toBe(403)
    // The provider's redirect carries no session, so the page itself must not need one or use the code.
    const landing = await second.inject({
      url: `/oauth/callback?state=${await start()}&code=%3C/script%3E`,
    })
    expect(landing.statusCode).toBe(200)
    expect(landing.body).not.toContain('"</script>"')
    expect(landing.headers['content-security-policy']).toMatch(/script-src 'nonce-/)
  } finally {
    await second.close()
    await c.close()
    await f.cleanup()
  }
})
it('P23 remapping keeps markups and refuses duplicates, currency and occupancy mismatches', async () => {
  const f = await fixture()
  const listing = (more: Partial<Listing> = {}): Listing => ({
    name: 'Suite',
    property: 'house',
    room: 'suite',
    rate: 'base',
    bookings: [],
    ...more,
  })
  try {
    const id = await link(f)
    const other = await tenant(f.org, async (tx) => {
      const t = await tx.one<{ id: string }>(
        "insert into unit_types(property_id,name) values($1,'Loft') returning id",
        [f.property],
      )
      await tx.rows("insert into rate_plans(unit_type_id,name,is_default) values($1,'Flexible',true)", [
        t.id,
      ])
      await tx.rows('update channel_mappings set markup_percentage=12.5,fixed_fee_addition=3')
      return t.id
    })
    const map = (rooms: Listing[], matches: string[]) =>
      tenant(f.org, (tx) => remap(tx, id, rooms, matches))
    for (const [rooms, matches] of [
      [
        [listing(), listing()],
        [f.type, other],
      ],
      [
        [listing(), listing({ room: 'b' })],
        [f.type, f.type],
      ],
      [[listing({ currency: 'EUR' })], [f.type]],
      [[listing({ occupancy: 6 })], [f.type]],
      [[], []],
    ] as [Listing[], string[]][])
      await expect(map(rooms, matches)).rejects.toMatchObject({ statusCode: 409 })
    await map([listing({ room: 'renamed', currency: 'USD', occupancy: 2 })], [f.type])
    const mappings = () =>
      tenant(f.org, (tx) =>
        tx.rows(
          'select unit_type_id type,external_room_id room,markup_percentage markup,fixed_fee_addition fee,sync_enabled live from channel_mappings order by created_at',
        ),
      )
    expect(await mappings()).toEqual([
      { type: f.type, room: 'renamed', markup: '12.50', fee: '3.00', live: true },
    ])
    // Dropping a room type switches it off without forgetting its price rule.
    await map([listing({ room: 'renamed' })], [other])
    expect(await mappings()).toMatchObject([
      { type: f.type, markup: '12.50', live: false },
      { type: other, markup: '0.00', live: true },
    ])
    await expect(
      tenant(f.org, (tx) => tx.rows('update channel_mappings set sync_enabled=true')),
    ).rejects.toMatchObject({ code: '23505' })
  } finally {
    await f.cleanup()
  }
})
it('P32 compares the channel with local records, repairs what it can and reports the rest', async () => {
  const f = await fixture(),
    mock = new MockOTA()
  try {
    await link(f)
    await receive(f.org, [
      stay('kept', '2031-01-01', '2031-01-03'),
      stay('vanished', '2031-02-01', '2031-02-02'),
    ])
    const { today } = await tenant(f.org, (tx) =>
      tx.one<{ today: string }>("select local_today('UTC') today"),
    )
    mock.inventory.set('x', { property: 'house', room: 'suite', day: today, available: 7 })
    const remote = (id: string, a: string, b: string) => stay(id, a, b) as (typeof mock.bookings)[number]
    mock.bookings = [
      remote('kept', '2031-01-01', '2031-01-03'),
      remote('missed', '2031-03-01', '2031-03-02'),
    ]
    await reconcile(f.org, { mock })
    const drift = await tenant(f.org, (tx) =>
      tx.rows('select kind,subject,local,remote from drift_reports order by kind,subject'),
    )
    expect(drift).toEqual([
      { kind: 'availability', subject: 'suite', local: { available: 1 }, remote: { available: 7 } },
      {
        kind: 'reservation_missing_local',
        subject: 'missed',
        local: null,
        remote: { status: 'confirmed', start: '2031-03-01', end: '2031-03-02' },
      },
      {
        kind: 'reservation_missing_remote',
        subject: 'vanished',
        local: { status: 'confirmed', start: '2031-02-01', end: '2031-02-02' },
        remote: null,
      },
    ])
    expect(await saved(f.org, 'missed')).toMatchObject({ status: 'confirmed' })
    // A stay the channel no longer lists might still have a guest, so a person decides.
    expect(await saved(f.org, 'vanished')).toMatchObject({ status: 'confirmed' })
    expect(await tenant(f.org, (tx) => tx.rows('select kind from staff_alerts'))).toEqual([
      { kind: 'reservation_drift' },
    ])
    expect(
      await tenant(f.org, (tx) => tx.rows("select id from ari_outbox where reason='reconciliation'")),
    ).toHaveLength(1)
  } finally {
    await f.cleanup()
  }
})
it('F03 a message interrupted mid-send is reported, not sent twice', async () => {
  const f = await fixture(),
    mock = new MockOTA()
  try {
    await link(f)
    await receive(f.org, [stay('m', '2031-01-01', '2031-01-03')])
    const { id } = await saved(f.org, 'm')
    await tenant(f.org, (tx) =>
      tx.rows(
        "insert into messages(reservation_id,thread_id,message_id,body,sender,status,claimed_at) values($1,'t','m1','Hello','host','sending',now()-interval '6 minutes')",
        [id],
      ),
    )
    await sendMessages(f.org, { mock })
    expect(mock.messages).toEqual([])
    expect(await tenant(f.org, (tx) => tx.rows('select status from messages'))).toEqual([
      { status: 'failed' },
    ])
    expect(await tenant(f.org, (tx) => tx.rows('select kind from staff_alerts'))).toEqual([
      { kind: 'message_failed' },
    ])
  } finally {
    await f.cleanup()
  }
})
