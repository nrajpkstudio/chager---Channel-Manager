import { afterEach, expect, it, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import { randomBytes, randomUUID, scryptSync } from 'node:crypto'
import { TOTP } from 'otpauth'
import { fixture } from './fixture'
import { client } from './client'
import { migrateAdmin, tenant, runtimeRoleProblems } from '../packages/db'
import { demoOrg, productionProblems } from '../packages/config'
import { redact } from '../packages/log'
import { outbound } from '../packages/adapters/http'
import { allow } from '../packages/cache'
import { mutate, snapshot } from '../apps/api/operations'

afterEach(() => vi.unstubAllEnvs())
const random = () => randomBytes(32).toString('base64')
const live = () => ({
  NODE_ENV: 'production',
  SESSION_KEY: random(),
  WEBHOOK_SECRET: random(),
  ORG_IDS: randomUUID(),
  DATABASE_URL: 'postgresql://app@db.internal/guestfrom',
  REDIS_URL: 'rediss://cache.internal:6379',
  KMS_MODE: 'aws',
  KMS_KEY_ID: 'alias/guestfrom',
  APP_ORIGIN: 'https://app.example.com',
})
it('P01 accepts a complete production profile and names every missing or default value', () => {
  expect(productionProblems(live(), 'api')).toEqual([])
  for (const name of Object.keys(live()).filter((n) => n !== 'NODE_ENV'))
    expect(productionProblems({ ...live(), [name]: undefined }, 'api').join(), name).toContain(name)
  for (const [name, value] of [
    ['ORG_IDS', demoOrg],
    ['REDIS_URL', 'redis://localhost:6379'],
    ['DATABASE_URL', 'postgresql://x@127.0.0.1/y'],
    ['KMS_MODE', 'local_mock'],
    ['SESSION_KEY', 'change-me'],
    ['APP_ORIGIN', 'http://app.example.com'],
  ])
    expect(productionProblems({ ...live(), [name]: value }, 'api').join(), name).toContain(name)
  const same = random()
  expect(productionProblems({ ...live(), SESSION_KEY: same, WEBHOOK_SECRET: same }, 'api')).toHaveLength(
    1,
  )
  expect(productionProblems({}, 'api')).toEqual([])
})
it.each(['api', 'worker'])('P01 the %s process exits 1 before opening anything', (service) => {
  const run = spawnSync('node_modules/.bin/tsx', [`apps/${service}/main.ts`], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'production' },
    encoding: 'utf8',
    timeout: 15000,
  })
  expect(run.status).toBe(1)
  expect(run.stderr).toContain('Refusing to start: SESSION_KEY is missing')
  expect(run.stderr).toContain('Refusing to start: KMS_MODE must be aws or oci')
})
it('P01 production has no demo sign-in, mock hook or simulated channel', async () => {
  const f = await fixture(),
    c = await client(f.org, { boss: 'owner' })
  try {
    vi.stubEnv('AUTH_USERS', undefined)
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('ORG_IDS', f.org)
    vi.stubEnv('SESSION_KEY', random())
    vi.stubEnv('WEBHOOK_SECRET', random())
    expect((await c.app.inject({ url: '/workspace' })).statusCode).toBe(401)
    const demo = await c.app.inject({
      method: 'POST',
      url: '/mobile/login',
      payload: { demo: true },
      headers: { 'x-guestfrom': '1' },
    })
    expect(demo.statusCode).toBe(400)
    const hook = await c.app.inject({ method: 'POST', url: `/hooks/${f.org}/mock`, payload: {} })
    expect(hook.statusCode).toBe(404)
    vi.resetModules()
    const { adapters } = await import('../packages/adapters')
    expect(Object.keys(adapters)).toEqual(['channex'])
  } finally {
    await c.close()
    await f.cleanup()
  }
})
/** Two properties, one with a guest arriving and one with an email, phone, message and channel. */
async function hotel() {
  const f = await fixture(2)
  const other = await tenant(f.org, async (tx) => {
    const today = (await tx.one<{ d: string }>('select current_date d')).d
    const p = await tx.one<{ id: string }>(
      "insert into properties(name,city,country_code,address) values('Second','Lisbon','PT','2 Rua') returning id",
    )
    const t = await tx.one<{ id: string }>(
      "insert into unit_types(property_id,name) values($1,'Loft') returning id",
      [p.id],
    )
    const u = await tx.one<{ id: string }>(
      "insert into units(unit_type_id,unit_number,housekeeping_status) values($1,'9','clean') returning id",
      [t.id],
    )
    const plan = await tx.one<{ id: string }>(
      "insert into rate_plans(unit_type_id,name,base_price,is_default) values($1,'Flexible',777,true) returning id",
      [t.id],
    )
    for (const [property, type, unit, guest] of [
      [f.property, f.type, f.rooms[0], 'Zelda'],
      [p.id, t.id, u.id, 'Quentin'],
    ]) {
      const b = await tx.one<{ id: string }>(
        `insert into reservations(property_id,unit_type_id,assigned_unit_id,channel_code,status,stay_range,guest_first_name,guest_email,guest_phone,total_amount)
         values($1,$2,$3,'Airbnb','confirmed',daterange($4::date-2,$4::date+2),$5,'secret@guest.test','+15550001111',4321) returning id`,
        [property, type, unit, today, guest],
      )
      await tx.rows(
        "insert into messages(reservation_id,thread_id,message_id,body,sender,status) values($1,'t',$2,$3,'guest','unread')",
        [b.id, randomUUID(), 'note from ' + guest],
      )
    }
    const c = await tx.one<{ id: string }>(
      "insert into channel_connections(provider_code,channel_code,encrypted_credentials,kms_key_id) values('mock','Airbnb','{\"blob\":\"CREDENTIAL\"}','k') returning id",
    )
    await tx.rows(
      "insert into channel_mappings(channel_connection_id,unit_type_id,rate_plan_id,external_property_id,external_room_id,external_rate_id) values($1,$2,$3,'a','b','c')",
      [c.id, f.type, f.plan],
    )
    await tx.rows(
      'insert into daily_rate_overrides(rate_plan_id,stay_date,price) values($1,$3,555),($2,$3,666)',
      [f.plan, plan.id, today],
    )
    await tx.rows("update units set housekeeping_status='dirty' where id=$1", [f.rooms[0]])
    return { property: p.id, unit: u.id, type: t.id }
  })
  return { ...f, other }
}
it('P02 every role sees only what it needs over HTTP', async () => {
  const f = await hotel()
  const c = await client(f.org, {
    owner: 'owner',
    admin: 'admin',
    revenue: 'revenue_manager',
    desk: 'front_desk',
    maid: 'housekeeping',
    investor: 'property_owner',
  })
  try {
    await tenant(f.org, async (tx) => {
      await tx.rows("insert into member_properties(user_id,property_id) values('investor',$1)", [
        f.other.property,
      ])
      await tx.rows("update units set assigned_housekeeper='maid' where id=$1", [f.other.unit])
    })
    const { api } = await import('../packages/shared')
    const see = async (user: string) => {
      const res = await c.get(user, '/workspace')
      expect(res.statusCode, user).toBe(200)
      expect(res.body, user).not.toMatch(/secret@guest|15550001111|CREDENTIAL/)
      // Random IDs can contain the amounts looked for below.
      const body = res.body.replace(/[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}/g, 'id')
      return { body, data: api.workspace.output.parse(res.json()) }
    }
    for (const user of ['owner', 'admin', 'desk']) {
      const { data } = await see(user)
      expect(data.units).toHaveLength(3)
      expect(data.bookings.map((b) => b.guest).sort()).toEqual(['Quentin', 'Zelda'])
      expect(data.messages).toHaveLength(2)
    }
    const revenue = await see('revenue')
    expect(revenue.data.rates).toHaveLength(2)
    expect(revenue.body).not.toMatch(/Zelda|Quentin|note from/)
    const maid = await see('maid')
    // The dirty turnover and the assigned room, but not the clean unassigned one.
    expect(maid.data.units.map((u) => u.id).sort()).toEqual([f.rooms[0], f.other.unit].sort())
    expect(maid.data.units.every((u) => u.price === null)).toBe(true)
    expect(maid.data).toMatchObject({ bookings: [], rates: [], messages: [], channels: [], logs: [] })
    expect(maid.body).not.toMatch(/Zelda|Quentin|4321|777|666|555|Airbnb/)
    const investor = await see('investor')
    expect(investor.data.units.map((u) => u.id)).toEqual([f.other.unit])
    expect(investor.data.bookings.map((b) => b.guest)).toEqual(['Quentin'])
    expect(investor.data.channels).toEqual([])
    expect(investor.body).not.toMatch(/Zelda|Harbor|555/)
  } finally {
    await c.close()
    await f.cleanup()
  }
})
it('P02 housekeeping cannot touch a room outside its list and property owners start with nothing', async () => {
  const f = await hotel()
  try {
    await expect(
      tenant(f.org, (tx) =>
        mutate(tx, 'maid', 'housekeeping', { action: 'clean', id: f.rooms[1], value: 'dirty' }),
      ),
    ).rejects.toMatchObject({ statusCode: 403 })
    const empty = await tenant(f.org, (tx) => snapshot(tx, 'nobody', 'property_owner'))
    expect(empty).toMatchObject({ units: [], bookings: [], messages: [], rates: [] })
  } finally {
    await f.cleanup()
  }
})
it('P02 live events carry the same limits and stop when access is removed', async () => {
  const f = await hotel(),
    c = await client(f.org, { maid: 'housekeeping', owner: 'owner' })
  try {
    vi.stubEnv('SSE_INTERVAL_MS', '50')
    const address = await c.app.listen({ host: '127.0.0.1', port: 0 })
    const open = async (user: string) => {
      const res = await fetch(address + '/events', {
        headers: { authorization: 'Bearer ' + c.tokens[user] },
      })
      return res.body!.pipeThrough(new TextDecoderStream()).getReader()
    }
    const owner = await open('owner'),
      maid = await open('maid')
    expect(JSON.parse((await owner.read()).value!.slice(6)).message).toBeTruthy()
    const event = JSON.parse((await maid.read()).value!.slice(6))
    expect(event).toMatchObject({ pending: 0, failed: 0, booking: null, message: null })
    expect(event.change).toBeTruthy()
    await owner.cancel()
    await tenant(f.org, (tx) => tx.rows("delete from organization_members where user_id='maid'"))
    let done = false
    for (let i = 0; i < 40 && !done; i++) done = (await maid.read()).done
    expect(done).toBe(true)
  } finally {
    await c.close()
    await f.cleanup()
  }
})
it('P03 one tenant can never reach another through the API with a valid session', async () => {
  const a = await hotel(),
    b = await hotel(),
    c = await client(a.org, { owner: 'owner' })
  try {
    const { units } = (await c.get('owner', '/workspace')).json()
    expect(units.map((u: { id: string }) => u.id)).not.toContain(b.rooms[0])
    const target = await tenant(b.org, (tx) =>
      tx.one<{ id: string }>('select id from reservations limit 1'),
    )
    for (const payload of [
      { action: 'clean', id: b.rooms[0], value: 'clean' },
      { action: 'no_show', id: target.id },
      { action: 'block', unit: b.rooms[1], start: '2031-01-01', end: '2031-01-02' },
      { action: 'read', id: target.id },
    ])
      expect((await c.post('owner', '/change', payload)).statusCode, payload.action).toBe(404)
    expect((await c.get('owner', '/inbox/' + target.id)).json().messages).toEqual([])
    expect((await c.get('owner', '/audit/export?format=jsonl')).body).not.toContain(b.org)
  } finally {
    await c.close()
    await a.cleanup()
    await b.cleanup()
  }
})
it('P05 the application login is a plain member of the runtime role', async () => {
  const problems = await runtimeRoleProblems()
  if (process.env.MIGRATION_DATABASE_URL) expect(problems).toEqual([])
  else expect(problems.length).toBeGreaterThan(0)
})
it('P04 throttles and revokes sessions across instances', async () => {
  const f = await fixture(),
    user = 'desk-' + randomUUID(),
    otp = new TOTP()
  const c = await client(f.org, { [user]: 'owner' })
  vi.stubEnv(
    'AUTH_USERS',
    JSON.stringify([
      {
        user,
        org: f.org,
        salt: 's',
        hash: scryptSync('pw', 's', 32).toString('hex'),
        otp: otp.secret.base32,
      },
    ]),
  )
  const { buildApi } = await import('../apps/api/server')
  const second = buildApi()
  const login = (app: typeof second, password: string) =>
    app.inject({
      method: 'POST',
      url: '/login',
      payload: { user, password, code: otp.generate() },
      headers: { 'x-guestfrom': '1', 'x-forwarded-for': randomUUID().slice(0, 8) },
    })
  try {
    const ok = await login(c.app, 'pw')
    const cookie = String(ok.headers['set-cookie'])
    for (const flag of ['HttpOnly', 'SameSite=Strict']) expect(cookie).toContain(flag)
    const as = (app: typeof second, url: string, method: 'GET' | 'POST' = 'GET') =>
      app.inject({ method, url, headers: { cookie: cookie.split(';')[0], 'x-guestfrom': '1' } })
    expect((await as(second, '/workspace')).statusCode).toBe(200)
    expect((await as(c.app, '/logout', 'POST')).statusCode).toBe(200)
    expect((await as(second, '/workspace')).statusCode).toBe(401)
    const codes = []
    for (let i = 0; i < 7; i++) codes.push((await login(i % 2 ? c.app : second, 'bad')).statusCode)
    expect(codes.slice(0, 5)).toEqual([401, 401, 401, 401, 401])
    expect(codes.at(-1)).toBe(429)
    const trail = await tenant(f.org, (tx) =>
      tx.rows<{ action: string }>('select action from audit_events where actor=$1 order by created_at', [
        user,
      ]),
    )
    expect(trail.map((t) => t.action)).toEqual(
      expect.arrayContaining(['login', 'logout', 'login_failed']),
    )
  } finally {
    await second.close()
    await c.close()
    await f.cleanup()
  }
})
it('P04 counts attempts atomically', async () => {
  const name = randomUUID()
  const results = await Promise.all(Array.from({ length: 20 }, () => allow(name, 6, 60)))
  expect(results.filter(Boolean)).toHaveLength(6)
})
it('P07 rejects foreign origins and sends protective headers', async () => {
  const f = await fixture(),
    c = await client(f.org, { owner: 'owner' })
  vi.stubEnv('APP_ORIGIN', 'https://app.example.com')
  try {
    const sync = (origin?: string) =>
      c.post('owner', '/change', { action: 'sync' }, origin ? { origin } : {})
    expect((await sync('https://evil.test')).statusCode).toBe(403)
    const good = await sync('https://app.example.com')
    expect(good.statusCode).toBe(200)
    expect(good.headers).toMatchObject({
      'access-control-allow-origin': 'https://app.example.com',
      'x-frame-options': 'DENY',
      // 'no-referrer' would make browsers send our own consent form as 'Origin: null', which is refused.
      'referrer-policy': 'same-origin',
      'x-content-type-options': 'nosniff',
    })
    expect(good.headers['content-security-policy']).toContain("default-src 'none'")
    expect(good.headers['strict-transport-security']).toMatch(/max-age=\d{8}/)
    const preflight = (origin: string) =>
      c.app.inject({ method: 'OPTIONS', url: '/change', headers: { origin } })
    expect((await preflight('https://app.example.com')).statusCode).toBe(204)
    expect((await preflight('https://evil.test')).statusCode).toBe(403)
    const missing = await c.app.inject({
      method: 'POST',
      url: '/change',
      payload: { action: 'sync' },
      headers: { authorization: 'Bearer ' + c.tokens.owner },
    })
    expect(missing.statusCode).toBe(403)
  } finally {
    await c.close()
    await f.cleanup()
  }
})
it('P07 redacts personal data and secrets from logs', () => {
  const out = JSON.stringify(
    redact({
      guest_first_name: 'Zelda',
      nested: [{ email: 'a@b.co', apiKey: 'k', note: 'call +1 555 000 1111 or mail a@b.co' }],
      url: 'postgresql://user:hunter2@db/x',
      start: '2030-01-05',
      id: 'b4111111-1111-4111-8111-111111111111',
      amount: 12,
    }),
  )
  expect(out).not.toMatch(/Zelda|a@b\.co|"k"|555 000|hunter2/)
  expect(out).toContain('2030-01-05')
  expect(out).toContain('b4111111-1111-4111-8111-111111111111')
})
it('P09 records who changed what, from where, without guest data, and exports it', async () => {
  const f = await fixture(),
    c = await client(f.org, { owner: 'owner', desk: 'front_desk' })
  try {
    const book = await c.post(
      'desk',
      '/change',
      {
        action: 'book',
        unit: f.rooms[0],
        start: '2031-02-01',
        end: '2031-02-03',
        guest: '=Zelda',
        email: 'z@guest.test',
      },
      { 'user-agent': 'Front desk iPad' },
    )
    expect(book.statusCode).toBe(200)
    const rate = {
      action: 'rate',
      unit: f.rooms[0],
      start: '2031-03-01',
      end: '2031-03-02',
      price: 200,
      min: 1,
      cta: false,
      ctd: false,
      stop: false,
    }
    await c.post('owner', '/change', rate)
    await c.post('owner', '/change', { ...rate, price: 240 })
    await c.get('desk', '/workspace')
    const events = await tenant(f.org, (tx) =>
      tx.rows<{
        actor: string
        action: string
        ip: string
        user_agent: string
        target_id: string
        before: unknown
        after: unknown
      }>('select * from audit_events order by created_at'),
    )
    const booked = events.find((e) => e.action === 'book')!
    expect(booked).toMatchObject({ actor: 'desk', ip: '127.0.0.1', user_agent: 'Front desk iPad' })
    expect(booked.after).toMatchObject({ status: 'confirmed', guest_first_name: '[redacted]' })
    const [, second] = events.filter((e) => e.action === 'rate')
    expect(JSON.stringify(second.before)).toContain('200')
    expect(JSON.stringify(second.after)).toContain('240')
    expect(events.some((e) => e.action === 'workspace_read' && e.actor === 'desk')).toBe(true)
    expect(JSON.stringify(events)).not.toMatch(/Zelda|z@guest/)
    expect((await c.get('desk', '/audit/export?format=csv')).statusCode).toBe(403)
    const lines = (await c.get('owner', '/audit/export?format=jsonl')).body.trim().split('\n')
    expect(lines.map((l) => JSON.parse(l).action)).toEqual(expect.arrayContaining(['book', 'rate']))
    const csv = await c.get('owner', '/audit/export?format=csv')
    expect(csv.headers['content-type']).toContain('text/csv')
    expect(csv.body.split('\n')[0]).toContain('actor,action')
    for (const sql of [
      "update audit_events set actor='x'",
      'delete from audit_events',
      'delete from sync_audit_logs',
    ])
      await expect(tenant(f.org, (tx) => tx.rows(sql))).rejects.toMatchObject({ code: '42501' })
    // Not even the schema owner can rewrite history.
    await expect(
      migrateAdmin(
        (tx) => tx.rows("update audit_events set actor='x' where organization_id=$1", [f.org]),
        f.org,
      ),
    ).rejects.toMatchObject({ code: '42501' })
  } finally {
    await c.close()
    await f.cleanup()
  }
})
it('P14 bounds statements and locks and refuses network calls inside a transaction', async () => {
  const f = await fixture()
  try {
    await expect(tenant(f.org, (tx) => tx.rows('select pg_sleep(6)'))).rejects.toMatchObject({
      code: '57014',
    })
    expect(await tenant(f.org, (tx) => tx.one("select current_setting('lock_timeout') l"))).toEqual({
      l: '2s',
    })
    await expect(tenant(f.org, () => outbound('http://127.0.0.1:9', {}))).rejects.toThrow(
      'Network calls are not allowed inside a database transaction',
    )
  } finally {
    await f.cleanup()
  }
}, 15000)
it('P11 reports liveness separately from readiness', async () => {
  const f = await fixture(),
    c = await client(f.org, {})
  try {
    expect((await c.app.inject({ url: '/healthz' })).json()).toEqual({ ok: true })
    expect((await c.app.inject({ url: '/readyz' })).json()).toEqual({
      ok: true,
      database: true,
      redis: true,
    })
  } finally {
    await c.close()
    await f.cleanup()
  }
})
it('P01 has no demo sign-in on a developer machine either', async () => {
  const f = await fixture(),
    c = await client(f.org, { boss: 'owner' })
  try {
    vi.stubEnv('AUTH_USERS', undefined)
    const demo = await c.app.inject({
      method: 'POST',
      url: '/mobile/login',
      payload: { demo: true },
      headers: { 'x-guestfrom': '1' },
    })
    expect(demo.statusCode).toBe(400)
  } finally {
    await c.close()
    await f.cleanup()
  }
})
it('P04 keeps the session cookie HTTPS-only in production, and usable in Safari on local http', async () => {
  const f = await fixture(),
    c = await client(f.org, { boss: 'owner' })
  const cookie = async () =>
    String(
      (
        await c.app.inject({
          method: 'POST',
          url: '/logout',
          payload: {},
          headers: { 'x-guestfrom': '1' },
        })
      ).headers['set-cookie'],
    )
  try {
    expect(await cookie()).toContain('HttpOnly; SameSite=Strict')
    // Safari drops Secure cookies on http://localhost, so sign-in would silently do nothing.
    expect(await cookie()).not.toContain('Secure')
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('SESSION_KEY', random())
    expect(await cookie()).toContain('Secure; HttpOnly; SameSite=Strict')
  } finally {
    await c.close()
    await f.cleanup()
  }
})
