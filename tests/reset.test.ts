import { afterEach, expect, it, vi } from 'vitest'
import { TOTP, Secret } from 'otpauth'
import { randomBytes, randomInt, randomUUID } from 'node:crypto'
import { client } from './client'
import { fixture } from './fixture'
import { tenant } from '../packages/db'
import { encrypt } from '../packages/security'
import { hashPassword } from '../apps/api/auth'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})
type Sent = { to: string; subject: string; text: string }
const visitor = () => [10, randomInt(255), randomInt(255), randomInt(255)].join('.')
/** One person with a password and an authenticator, and an inbox to read. */
async function setup() {
  const f = await fixture(),
    user = `host.${randomUUID().slice(0, 8)}@example.com`,
    c = await client(f.org, { [user]: 'owner' }),
    sent: Sent[] = [],
    key = new Secret({ size: 20 }),
    old = randomBytes(12).toString('hex'),
    home = visitor()
  vi.stubEnv('APP_ORIGIN', 'https://guestfrom.app')
  vi.stubEnv('RESEND_API_KEY', 'test-only')
  vi.stubEnv('MAIL_FROM', 'Guestfrom <invites@guestfrom.app>')
  vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
    sent.push(JSON.parse(init.body))
    return new Response('{}')
  })
  const { salt, hash } = await hashPassword(old)
  const otp = await encrypt({ seed: key.base32 }, f.org + ':otp:' + user)
  await tenant(f.org, (tx) =>
    tx.rows('insert into member_credentials(user_id,salt,hash,otp) values($1,$2,$3,$4)', [
      user,
      salt,
      hash,
      otp,
    ]),
  )
  const post = (url: string, payload: object, remoteAddress = home) =>
    c.app.inject({ method: 'POST', url, payload, remoteAddress, headers: { 'x-guestfrom': '1' } })
  const code = () => new TOTP({ secret: key }).generate()
  return {
    f,
    c,
    user,
    old,
    sent,
    post,
    code,
    login: async (password: string) =>
      (await post('/login', { user, password, code: code() }, visitor())).statusCode,
    link: async () => {
      const before = sent.length
      expect((await post('/reset', { email: user }, visitor())).statusCode).toBe(200)
      await vi.waitFor(() => expect(sent).toHaveLength(before + 1))
      return sent.at(-1)?.text.match(/https:\/\/guestfrom\.app\/reset#(\S+)/)?.[1] ?? ''
    },
    done: async () => {
      await c.close()
      await f.cleanup()
    },
  }
}
const fresh = () => randomBytes(12).toString('hex')

it('sets a new password from the emailed link and ends every session', async () => {
  const { f, c, user, old, sent, post, code, login, link, done } = await setup()
  try {
    expect((await c.get(user, '/workspace')).statusCode).toBe(200)
    const token = await link(),
      password = fresh()
    expect(sent[0]).toMatchObject({ to: user, subject: 'Reset your Guestfrom password' })
    expect((await post('/reset/accept', { token, password, code: code() })).statusCode).toBe(200)
    expect((await c.get(user, '/workspace')).statusCode).toBe(401)
    expect(await login(old)).toBe(401)
    expect(await login(password)).toBe(200)
    // The person is told, in case it was not them.
    await vi.waitFor(() => expect(sent.at(-1)?.subject).toBe('Your Guestfrom password was changed'))
    const events = await tenant(f.org, (tx) =>
      tx.rows("select actor,action from audit_events where action like 'password%'"),
    )
    expect(events).toEqual([{ actor: user, action: 'password_reset' }])
  } finally {
    await done()
  }
})
it('needs the authenticator too, so an open inbox is not enough', async () => {
  const { user, old, post, login, link, done } = await setup()
  try {
    const token = await link(),
      attempt = (body: object) => post('/reset/accept', { token, password: fresh(), ...body }, visitor())
    expect((await attempt({})).statusCode).toBe(400)
    const wrong: number[] = []
    for (let i = 0; i < 7; i++) wrong.push((await attempt({ code: 'abcdef' })).statusCode)
    // Guessing is limited for the account, however many connections it comes from.
    expect(wrong).toEqual([401, 401, 401, 401, 401, 401, 429])
    expect(await login(old)).toBe(200)
    expect(user).toBeTruthy()
  } finally {
    await done()
  }
})
it('spends every open link the moment one is used', async () => {
  const { post, code, link, done } = await setup()
  try {
    const first = await link(),
      second = await link(),
      use = async (token: string) =>
        (await post('/reset/accept', { token, password: fresh(), code: code() })).statusCode
    expect(await use(second)).toBe(200)
    expect(await use(second)).toBe(404)
    expect(await use(first)).toBe(404)
  } finally {
    await done()
  }
})
it('refuses changed and expired links, and links made for something else', async () => {
  const { user, c, post, code, link, done } = await setup()
  const { sealLink } = await import('../apps/api/links')
  try {
    const [body, mac] = (await link()).split('.')
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString())
    const altered = Buffer.from(JSON.stringify({ ...claims, user: 'else@example.com' }))
    for (const token of [
      altered.toString('base64url') + '.' + mac,
      sealLink('reset', { ...claims, expires: Date.now() - 1 }),
      sealLink('signup', claims),
      c.tokens[user],
      'nonsense',
    ])
      expect(
        (await post('/reset/accept', { token, password: fresh(), code: code() })).statusCode,
        token,
      ).toBe(404)
  } finally {
    await done()
  }
})
it('never says whether an address has an account', async () => {
  const { user, sent, post, done } = await setup()
  try {
    const unknown = await post('/reset', { email: 'nobody.' + user }, visitor()),
      known = await post('/reset', { email: user.toUpperCase() }, visitor())
    expect([unknown.statusCode, unknown.body]).toEqual([known.statusCode, known.body])
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    expect(sent[0].to).toBe(user)
    const again: number[] = []
    for (let i = 0; i < 3; i++) again.push((await post('/reset', { email: user }, visitor())).statusCode)
    expect(again).toEqual([200, 200, 429])
  } finally {
    await done()
  }
})
it('offers a reset only when email is set up', async () => {
  const { c, user, post, done } = await setup()
  try {
    const offer = async () => (await c.app.inject({ url: '/signup' })).json().reset
    expect(await offer()).toBe('https://guestfrom.app/reset')
    vi.stubEnv('RESEND_API_KEY', undefined)
    expect(await offer()).toBe(null)
    expect((await post('/reset', { email: user })).statusCode).toBe(503)
  } finally {
    await done()
  }
})
