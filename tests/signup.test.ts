import { afterEach, expect, it, vi } from 'vitest'
import { URI } from 'otpauth'
import { randomBytes, randomInt, randomUUID } from 'node:crypto'
import { client } from './client'
import { fixture } from './fixture'
import { migrateAdmin, orgs, serves, tenant } from '../packages/db'
import { productionProblems } from '../packages/config'
import { sign, secret } from '../packages/security'
import { issue } from '../apps/api/auth'
import { serveNew } from '../apps/worker/tenants'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})
type Sent = { to: string; subject: string; text: string; html: string }
async function setup() {
  const f = await fixture(),
    c = await client(f.org, { boss: 'owner' }),
    sent: Sent[] = [],
    made: string[] = []
  vi.stubEnv('APP_ORIGIN', 'https://guestfrom.app')
  vi.stubEnv('RESEND_API_KEY', 'test-only')
  vi.stubEnv('MAIL_FROM', 'Guestfrom <invites@guestfrom.app>')
  vi.stubEnv('SIGN_UP', 'open')
  let status = 200
  vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
    sent.push(JSON.parse(init.body))
    return new Response('{}', { status })
  })
  // Every test is its own visitor, so the per-connection limit of one never affects another.
  const visitor = () => [10, randomInt(255), randomInt(255), randomInt(255)].join('.')
  const home = visitor()
  const post = (url: string, payload: object, remoteAddress = home) =>
    c.app.inject({
      method: 'POST',
      url,
      payload,
      remoteAddress,
      headers: { 'x-guestfrom': '1' },
    })
  const linkToken = (mail = sent.at(-1)) => {
    const token = mail?.text.match(/https:\/\/guestfrom\.app\/signup#(\S+)/)?.[1] ?? ''
    if (token) made.push(JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString()).org)
    return token
  }
  return {
    f,
    c,
    sent,
    post,
    visitor,
    linkToken,
    failMail: () => (status = 500),
    done: async () => {
      await c.close()
      for (const org of made)
        await migrateAdmin((tx) => tx.rows('delete from organizations where id=$1', [org]), org)
      await f.cleanup()
    },
  }
}
const address = () => `Host.${randomUUID().slice(0, 8)}@Example.com`
const business = (email: string) => ({
  business: 'Harbour <b>Stays',
  email,
  currency: 'AED',
  timezone: 'Asia/Dubai',
})
const code = (otpauth: string) => {
  const parsed = URI.parse(otpauth)
  if (!('generate' in parsed)) throw Error('Not an authenticator')
  return parsed.generate()
}
const workspace = (org: string) =>
  tenant(org, (tx) =>
    tx.rows('select name,default_currency currency,timezone,billing_status billing from organizations'),
  )

it('turns a confirmed email into an owner with an empty workspace that signs in', async () => {
  const { sent, post, linkToken, done } = await setup()
  const email = address(),
    password = randomBytes(12).toString('hex')
  try {
    expect((await post('/signup', business(email))).json()).toEqual({ ok: true })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      to: email.toLowerCase(),
      subject: 'Confirm your email for Guestfrom',
    })
    expect(sent[0].html).toContain('Harbour &lt;b&gt;Stays')
    const token = linkToken(),
      [org] = [JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString()).org]
    const first = (await post('/signup/accept', { token })).json()
    expect(first).toMatchObject({ user: email.toLowerCase(), workspace: 'Harbour <b>Stays' })
    // Nothing exists until the very last step, so an abandoned sign-up leaves nothing behind.
    expect(await workspace(org)).toEqual([])
    expect((await post('/signup/accept', { token, password, code: '000000' })).statusCode).toBe(401)
    expect(await workspace(org)).toEqual([])
    const finish = { token, password, code: code(first.otpauth) }
    expect((await post('/signup/accept', finish)).statusCode).toBe(200)
    expect(await workspace(org)).toEqual([
      { name: 'Harbour <b>Stays', currency: 'AED', timezone: 'Asia/Dubai', billing: 'trialing' },
    ])
    const members = await tenant(org, (tx) => tx.rows('select user_id,role from organization_members'))
    expect(members).toEqual([{ user_id: email.toLowerCase(), role: 'owner' }])
    const login = await post('/login', { user: email, password, code: code(first.otpauth) })
    expect(login.statusCode).toBe(200)
    // The link is spent.
    expect((await post('/signup/accept', { token })).statusCode).toBe(409)
    expect((await post('/signup/accept', finish)).statusCode).toBe(409)
  } finally {
    await done()
  }
})
it('answers the same way for an address that already has an account, and tells only its owner', async () => {
  const { f, sent, post, done } = await setup()
  const email = address()
  try {
    await tenant(f.org, async (tx) => {
      await tx.rows("insert into organization_members(user_id,role) values($1,'admin')", [
        email.toLowerCase(),
      ])
      await tx.rows("insert into member_credentials(user_id,salt,hash,otp) values($1,'s','h','{}')", [
        email.toLowerCase(),
      ])
    })
    const known = await post('/signup', business(email)),
      unknown = await post('/signup', business(address()))
    expect([known.statusCode, known.body]).toEqual([unknown.statusCode, unknown.body])
    expect(sent[0].subject).toBe('You already have a Guestfrom account')
    expect(sent[0].text).not.toContain('/signup#')
  } finally {
    await done()
  }
})
it('refuses changed, expired and borrowed links', async () => {
  const { f, c, post, linkToken, done } = await setup()
  try {
    await post('/signup', business(address()))
    const [body, mac] = linkToken().split('.')
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString())
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
    const stale = encode({ ...claims, expires: Date.now() - 1 })
    for (const token of [
      encode({ ...claims, email: 'else@example.com' }) + '.' + mac,
      stale + '.' + sign(secret('SESSION_KEY'), 'signup:' + stale),
      // A session is signed with the same key but for another purpose.
      issue({ user: 'boss', org: f.org }).token,
      'nonsense',
    ])
      expect((await post('/signup/accept', { token })).statusCode, token).toBe(404)
    // Nor does a sign-up link work as a session.
    const borrowed = { authorization: 'Bearer ' + linkToken() }
    expect((await c.app.inject({ url: '/workspace', headers: borrowed })).statusCode).toBe(401)
  } finally {
    await done()
  }
})
it('limits sign-ups by address and by connection', async () => {
  const { post, visitor, done } = await setup()
  try {
    const email = address(),
      codes: number[] = []
    for (let i = 0; i < 4; i++)
      codes.push((await post('/signup', business(email), visitor())).statusCode)
    expect(codes).toEqual([200, 200, 200, 429])
    const one = visitor(),
      many: number[] = []
    for (let i = 0; i < 11; i++) many.push((await post('/signup', business(address()), one)).statusCode)
    expect(many.slice(0, 10).every((c) => c === 200)).toBe(true)
    expect(many[10]).toBe(429)
  } finally {
    await done()
  }
})
it('checks the details, and says so when the email could not be sent', async () => {
  const { sent, post, failMail, done } = await setup()
  try {
    for (const wrong of [{ email: 'nope' }, { business: ' ' }, { currency: 'KWD' }, { currency: 'XYZ' }])
      expect((await post('/signup', { ...business(address()), ...wrong })).statusCode).toBe(400)
    expect(sent).toEqual([])
    // An unknown time zone is not worth losing a customer over.
    expect((await post('/signup', { ...business(address()), timezone: 'Mars/One' })).statusCode).toBe(
      200,
    )
    failMail()
    expect((await post('/signup', business(address()))).statusCode).toBe(503)
  } finally {
    await done()
  }
})
it('stays closed unless it is switched on', async () => {
  const { c, post, linkToken, done } = await setup()
  try {
    expect((await c.app.inject({ url: '/signup' })).json()).toMatchObject({ open: true })
    await post('/signup', business(address()))
    const token = linkToken()
    vi.stubEnv('SIGN_UP', undefined)
    expect((await c.app.inject({ url: '/signup' })).json()).toMatchObject({ open: false })
    expect((await post('/signup', business(address()))).statusCode).toBe(404)
    expect((await post('/signup/accept', { token })).statusCode).toBe(404)
  } finally {
    await done()
  }
})
it('refuses to open sign-up in production without email or for a fixed list of workspaces', () => {
  const env = {
    NODE_ENV: 'production',
    SIGN_UP: 'open',
    ORG_IDS: 'all',
    RESEND_API_KEY: 'x',
    MAIL_FROM: 'a@guestfrom.app',
  }
  const named = (change: Record<string, string | undefined>) =>
    productionProblems({ ...env, ...change }, 'api')
      .filter((p) => /RESEND|MAIL|ORG_IDS|SIGN_UP/.test(p))
      .join()
  expect(named({})).toBe('')
  expect(named({ RESEND_API_KEY: undefined, MAIL_FROM: undefined })).toContain('RESEND_API_KEY')
  expect(named({ ORG_IDS: randomUUID() })).toContain('ORG_IDS')
  expect(named({ SIGN_UP: 'yes' })).toContain('SIGN_UP')
  expect(named({ SIGN_UP: undefined, ORG_IDS: randomUUID() })).toBe('')
})
it('serves every workspace, including one made a moment ago, only when told to', async () => {
  vi.stubEnv('ORG_IDS', 'all')
  const served = new Set(await orgs()),
    f = await fixture()
  try {
    expect(served.has(f.org)).toBe(false)
    const started: string[] = []
    expect(await serveNew(served, (org) => started.push(org))).toBe(1)
    expect(started).toEqual([f.org])
    expect(await serveNew(served, (org) => started.push(org))).toBe(0)
    expect(await serves(f.org)).toBe(true)
    expect(await serves(randomUUID())).toBe(false)
    vi.stubEnv('ORG_IDS', randomUUID())
    expect(await serves(f.org)).toBe(false)
  } finally {
    await f.cleanup()
  }
})
