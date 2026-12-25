import { afterEach, expect, it, vi } from 'vitest'
import { URI } from 'otpauth'
import { randomBytes, randomUUID } from 'node:crypto'
import { client } from './client'
import { fixture } from './fixture'
import { tenant } from '../packages/db'
import { productionProblems } from '../packages/config'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})
const anonymous = { 'x-guestfrom': '1' }
type Sent = { url: string; headers: Record<string, string>; body: Record<string, string> }
/** Stands in for the mail provider and keeps what it was asked to send. */
function mailbox(status = 200) {
  const sent: Sent[] = []
  vi.stubGlobal(
    'fetch',
    async (url: string, init: { headers: Record<string, string>; body: string }) => {
      sent.push({ url, headers: init.headers, body: JSON.parse(init.body) })
      return new Response(JSON.stringify({ id: 'mail' }), { status })
    },
  )
  return sent
}
async function setup() {
  const f = await fixture(),
    c = await client(f.org, { boss: 'owner', desk: 'front_desk' })
  vi.stubEnv('APP_ORIGIN', 'https://guestfrom.app')
  vi.stubEnv('RESEND_API_KEY', 'test-only')
  vi.stubEnv('MAIL_FROM', 'Guestfrom <invites@guestfrom.app>')
  const accept = (payload: object) =>
    c.app.inject({ method: 'POST', url: '/team/accept', payload, headers: anonymous })
  const done = async () => {
    await c.close()
    await f.cleanup()
  }
  return { f, c, accept, done }
}
const address = () => `New.${randomUUID().slice(0, 8)}@Example.com`

it('emails an invitation whose link opens an account that signs in with any letter case', async () => {
  const { f, c, accept, done } = await setup()
  const sent = mailbox()
  const email = address()
  try {
    await tenant(f.org, (tx) => tx.rows("update organizations set name='Sea <b>& Sand'"))
    const invited = (await c.post('boss', '/team/invite', { user: email, role: 'front_desk' })).json()
    expect(invited).toMatchObject({ emailed: true })
    expect(sent).toHaveLength(1)
    const [{ url, headers, body }] = sent
    expect(url).toBe('https://api.resend.com/emails')
    expect(headers).toMatchObject({
      Authorization: 'Bearer test-only',
      'Idempotency-Key': 'invite-' + invited.id,
    })
    expect(body).toMatchObject({
      from: 'Guestfrom <invites@guestfrom.app>',
      to: email.toLowerCase(),
      subject: 'Join Sea <b>& Sand on Guestfrom',
    })
    // The token sits after #, so opening the link never puts it in a web server log.
    expect(body.text).toContain('https://guestfrom.app/join#' + invited.token)
    expect(body.html).toContain('https://guestfrom.app/join#' + invited.token)
    expect(body.html).toContain('Sea &lt;b&gt;&amp; Sand')
    expect(body.html).not.toContain('<b>&')
    const { otpauth, user, workspace } = (await accept({ token: invited.token })).json()
    expect({ user, workspace }).toEqual({ user: email.toLowerCase(), workspace: 'Sea <b>& Sand' })
    const parsed = URI.parse(otpauth)
    if (!('generate' in parsed)) throw Error('Not an authenticator')
    const password = randomBytes(12).toString('hex')
    expect((await accept({ token: invited.token, password, code: parsed.generate() })).statusCode).toBe(
      200,
    )
    const signIn = await c.app.inject({
      method: 'POST',
      url: '/login',
      payload: { user: ' ' + email.toUpperCase(), password, code: parsed.generate() },
      headers: anonymous,
    })
    expect(signIn.statusCode).toBe(200)
  } finally {
    await done()
  }
})
it('keeps the invitation and hands back its link when no email could be sent', async () => {
  const { c, accept, done } = await setup()
  const invite = async (user: string) =>
    (await c.post('boss', '/team/invite', { user, role: 'housekeeping' })).json()
  try {
    mailbox(500)
    const refused = await invite(address())
    expect(refused.emailed).toBe(false)
    expect(refused.link).toBe('https://guestfrom.app/join#' + refused.token)
    expect((await accept({ token: refused.token })).statusCode).toBe(200)
    vi.stubGlobal('fetch', () => Promise.reject(Error('offline')))
    expect((await invite(address())).emailed).toBe(false)
    const sent = mailbox()
    expect((await invite('front-door')).emailed).toBe(false)
    vi.stubEnv('RESEND_API_KEY', undefined)
    expect((await invite(address())).emailed).toBe(false)
    expect(sent).toEqual([])
  } finally {
    await done()
  }
})
it('cancels an invitation, and only for managers', async () => {
  const { c, accept, done } = await setup()
  mailbox()
  try {
    const { id, token } = (
      await c.post('boss', '/team/invite', { user: address(), role: 'admin' })
    ).json()
    expect((await c.post('desk', '/team/cancel', { id })).statusCode).toBe(403)
    expect((await c.post('boss', '/team/cancel', { id })).statusCode).toBe(200)
    expect((await accept({ token })).statusCode).toBe(404)
    expect((await c.post('boss', '/team/cancel', { id })).statusCode).toBe(404)
  } finally {
    await done()
  }
})
it('stops one person from sending a flood of invitations', async () => {
  const { c, done } = await setup()
  mailbox()
  try {
    const codes: number[] = []
    for (let i = 0; i < 31; i++)
      codes.push(
        (await c.post('boss', '/team/invite', { user: address(), role: 'housekeeping' })).statusCode,
      )
    expect(codes.slice(0, 30).every((code) => code === 200)).toBe(true)
    expect(codes[30]).toBe(429)
  } finally {
    await done()
  }
})
it('refuses to start production with half of the email settings', () => {
  const named = (env: Record<string, string>) =>
    productionProblems({ NODE_ENV: 'production', ...env }, 'api').filter((p) => /RESEND|MAIL/.test(p))
  expect(named({})).toEqual([])
  expect(named({ RESEND_API_KEY: 'x' }).join()).toContain('MAIL_FROM')
  expect(named({ MAIL_FROM: 'a@guestfrom.app' }).join()).toContain('RESEND_API_KEY')
  expect(named({ RESEND_API_KEY: 'x', MAIL_FROM: 'Guestfrom <a@guestfrom.app>' })).toEqual([])
})
