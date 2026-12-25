import { it, expect, vi } from 'vitest'
import { scryptSync } from 'node:crypto'
import { TOTP } from 'otpauth'
import { fixture } from './fixture'
import { tenant } from '../packages/db'
import { api } from '../packages/shared'
import { shift } from '../packages/ari-engine'

it('uses password and TOTP, protects mobile operations and isolates device tokens', async () => {
  const f = await fixture(),
    other = await fixture()
  const otp = new TOTP()
  const user = 'desk',
    password = 'test local password',
    salt = 'test salt'
  const credentials = { user, password, code: otp.generate() }
  vi.stubEnv(
    'AUTH_USERS',
    JSON.stringify([
      {
        user,
        salt,
        org: f.org,
        otp: otp.secret.base32,
        hash: scryptSync(password, salt, 32).toString('hex'),
      },
    ]),
  )
  const { buildApi } = await import('../apps/api/server')
  const app = buildApi()
  const post = (url: string, payload: object, token?: string) =>
    app.inject({
      method: 'POST',
      url,
      payload,
      headers: { 'x-guestfrom': '1', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    })
  try {
    await tenant(f.org, (t) =>
      t.rows("insert into organization_members(user_id,role) values($1,'owner')", [user]),
    )
    expect((await post(api.login.path, { demo: true })).statusCode).toBe(401)
    expect((await post(api.login.path, { ...credentials, password: 'bad' })).statusCode).toBe(401)
    expect((await post(api.login.path, { ...credentials, code: 'abcdef' })).statusCode).toBe(401)
    const web = await post('/login', credentials)
    expect(web.headers['set-cookie']).toContain('HttpOnly')
    const login = await post(api.login.path, credentials)
    expect(login.statusCode).toBe(200)
    const { token } = api.login.output.parse(login.json())
    const push = { token: 'ExponentPushToken[abc-123]', platform: 'ios' }
    expect((await post(api.push.path, push)).statusCode).toBe(401)
    expect((await post(api.push.path, push, token + 'x')).statusCode).toBe(401)
    expect((await post(api.push.path, { ...push, token: 'invalid' }, token)).statusCode).toBe(400)
    for (let i = 0; i < 2; i++) expect((await post(api.push.path, push, token)).statusCode).toBe(200)
    const devices = (org: string) =>
      tenant(org, (t) => t.rows('select token,user_id from mobile_push_tokens'))
    expect(await devices(f.org)).toEqual([{ token: push.token, user_id: user }])
    expect(await devices(other.org)).toEqual([])
    expect((await post(api.push.path, { ...push, remove: true }, token)).statusCode).toBe(200)
    expect(await devices(f.org)).toEqual([])
    const load = async () => {
      const res = await app.inject({
        url: api.workspace.path,
        headers: { authorization: 'Bearer ' + token },
      })
      expect(res.statusCode).toBe(200)
      return api.workspace.output.parse(res.json())
    }
    const first = await load()
    const day = first.org.today,
      unit = f.rooms[0],
      end = shift(day, 3)
    const save = async (payload: object) => post(api.change.path, payload, token)
    expect((await save({ action: 'clean', id: unit, value: 'inspecting' })).statusCode).toBe(200)
    expect(
      (
        await save({
          action: 'rate',
          unit,
          start: day,
          end,
          price: 222,
          min: 2,
          cta: false,
          ctd: false,
          stop: false,
        })
      ).statusCode,
    ).toBe(200)
    expect((await save({ action: 'block', unit, start: day, end })).statusCode).toBe(200)
    const blocked = await load()
    expect(blocked.units[0].clean).toBe('inspecting')
    expect(blocked.rates).toHaveLength(3)
    const unblock = { action: 'unblock', id: blocked.bookings[0].id, day: shift(day, 1) }
    expect((await save(unblock)).statusCode).toBe(200)
    expect((await save(unblock)).statusCode).toBe(409)
    const split = await load()
    expect(split.bookings.map((b) => [b.start, b.end])).toEqual([
      [day, shift(day, 1)],
      [shift(day, 2), end],
    ])
    expect((await save({ action: 'unblock', id: split.bookings[0].id, day })).statusCode).toBe(200)
    expect((await save({ action: 'sync' })).statusCode).toBe(200)
    expect((await load()).health.pending).toBeGreaterThan(0)
    await tenant(f.org, (t) => t.rows("update organization_members set role='housekeeping'"))
    expect((await save({ action: 'sync' })).statusCode).toBe(403)
  } finally {
    await app.close()
    vi.unstubAllEnvs()
    await f.cleanup()
    await other.cleanup()
  }
})
