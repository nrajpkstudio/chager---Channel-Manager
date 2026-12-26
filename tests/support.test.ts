import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { buildApi } from '../apps/api/server'
import { productionProblems } from '../packages/config'

const key = randomBytes(24)
const app = buildApi()
const id = randomUUID()
/** What Resend's API returns for one received email. */
const received = {
  id,
  to: ['Support@Guestfrom.app'],
  from: 'jane@example.com',
  subject: 'Cannot sign in',
  text: 'It says my code is wrong.',
  html: '<p>It says my code is wrong.</p>',
  headers: { from: 'Jane <jane@example.com>' },
  cc: [],
  bcc: [],
  reply_to: [] as string[],
  received_for: [] as string[],
  authentication: { spf: 'pass', dkim: 'pass', dmarc: 'pass' },
  attachments: [] as object[],
}
type Sent = Record<string, unknown> & { text: string; html?: string }
let email: Partial<typeof received>, sent: { body: Sent; key: string }[], asked: string[], mail: number
beforeEach(() => {
  email = received
  sent = []
  asked = []
  mail = 200
  vi.stubEnv('APP_ORIGIN', 'https://guestfrom.app')
  vi.stubEnv('RESEND_API_KEY', 'test-only')
  vi.stubEnv('MAIL_FROM', 'Guestfrom <invites@guestfrom.app>')
  vi.stubEnv('RESEND_WEBHOOK_SECRET', 'whsec_' + key.toString('base64'))
  vi.stubEnv('SUPPORT_FORWARD_TO', 'owner+support@example.net')
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (init.method === 'POST') {
      const headers = init.headers as Record<string, string>
      sent.push({ body: JSON.parse(String(init.body)), key: headers['Idempotency-Key'] })
      return new Response('{}', { status: mail })
    }
    asked.push(url)
    return url.includes('/attachments')
      ? Response.json({
          data: [
            { filename: 'screen.png', content_id: 'img1', download_url: 'https://files.example/1' },
            { filename: null, content_id: null, download_url: 'https://files.example/2' },
          ],
        })
      : Response.json(email)
  })
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})
/** Delivers an event signed the way Resend signs them. */
function deliver(more: { type?: string; signer?: Buffer; at?: number; extra?: string } = {}) {
  const payload = JSON.stringify({ type: more.type ?? 'email.received', data: { email_id: id } })
  const stamp = String(Math.floor((more.at ?? Date.now()) / 1000))
  const signature = createHmac('sha256', more.signer ?? key)
    .update(`msg_1.${stamp}.${payload}`)
    .digest('base64')
  return app.inject({
    method: 'POST',
    url: '/hooks/resend',
    payload,
    headers: {
      'content-type': 'application/json',
      'svix-id': 'msg_1',
      'svix-timestamp': stamp,
      'svix-signature': (more.extra ?? '') + 'v1,' + signature,
    },
  })
}

it('forwards support mail so that a reply goes to the person who wrote', async () => {
  const response = await deliver()
  expect(response.statusCode).toBe(200)
  expect(sent).toHaveLength(1)
  expect(sent[0].key).toBe('support:' + id)
  expect(sent[0].body).toMatchObject({
    from: 'Guestfrom support <support@guestfrom.app>',
    to: 'owner+support@example.net',
    reply_to: ['jane@example.com'],
    subject: 'Cannot sign in',
  })
  expect(sent[0].body.text).toBe('From: Jane <jane@example.com>\n\nIt says my code is wrong.')
  expect(sent[0].body.html).toContain('From: Jane &lt;jane@example.com&gt;')
  expect(sent[0].body.html).toContain('<p>It says my code is wrong.</p>')
})
it('honours a reply address and copes with an email that has no subject or body', async () => {
  email = { ...received, reply_to: ['team@example.com'], subject: '', text: undefined, html: undefined }
  expect((await deliver()).statusCode).toBe(200)
  expect(sent[0].body).toMatchObject({ reply_to: ['team@example.com'], subject: '(no subject)' })
  expect(sent[0].body.text).toContain('From: Jane <jane@example.com>')
  expect(sent[0].body.html).toBeUndefined()
})
it('passes on attachments and pictures inside the message', async () => {
  email = { ...received, attachments: [{ id: 'a' }, { id: 'b' }] }
  await deliver()
  expect(sent[0].body.attachments).toEqual([
    { filename: 'screen.png', path: 'https://files.example/1', content_id: 'img1' },
    { filename: 'attachment', path: 'https://files.example/2' },
  ])
})
it('warns when the sender could not be confirmed', async () => {
  email = { ...received, authentication: { spf: 'fail', dkim: 'fail', dmarc: 'fail' } }
  await deliver()
  expect(sent[0].body.text).toContain('could not be confirmed')
  expect(sent[0].body.html).toContain('could not be confirmed')
})
it('leaves mail for other addresses, and its own mail, alone', async () => {
  email = { ...received, to: ['invites@guestfrom.app'] }
  expect((await deliver()).statusCode).toBe(200)
  email = { ...received, from: 'support@guestfrom.app' }
  expect((await deliver()).statusCode).toBe(200)
  expect(sent).toEqual([])
})
it('forwards mail that only copies support, or reached it through another address', async () => {
  email = { ...received, to: ['other@example.com'], received_for: ['support@guestfrom.app'] }
  await deliver()
  expect(sent).toHaveLength(1)
})
it('ignores other events without reading any mail', async () => {
  expect((await deliver({ type: 'email.delivered' })).statusCode).toBe(200)
  expect(asked).toEqual([])
  expect(sent).toEqual([])
})
it('refuses a wrong signature and an old one, and accepts a second key during a rotation', async () => {
  expect((await deliver({ signer: randomBytes(24) })).statusCode).toBe(401)
  expect((await deliver({ at: Date.now() - 6 * 60000 })).statusCode).toBe(401)
  expect((await app.inject({ method: 'POST', url: '/hooks/resend', payload: {} })).statusCode).toBe(401)
  expect(asked).toEqual([])
  expect((await deliver({ extra: 'v1,b2xkIHNpZ25hdHVyZQ== ' })).statusCode).toBe(200)
})
it('asks Resend to try again when the email cannot be passed on', async () => {
  mail = 500
  expect((await deliver()).statusCode).toBe(503)
})
it('does not exist until forwarding is set up', async () => {
  vi.stubEnv('SUPPORT_FORWARD_TO', '')
  expect((await deliver()).statusCode).toBe(404)
})
it('refuses to start with half of the forwarding settings', () => {
  const env = { NODE_ENV: 'production', RESEND_API_KEY: 'x', MAIL_FROM: 'a@b.co' }
  const about = (more: object) =>
    productionProblems({ ...env, ...more }, 'api').filter((p) => /SUPPORT|RESEND/.test(p))
  expect(about({})).toEqual([])
  expect(about({ SUPPORT_FORWARD_TO: 'me@example.com' })).toEqual(['RESEND_WEBHOOK_SECRET is missing'])
  expect(about({ RESEND_WEBHOOK_SECRET: 'whsec_x' })).toEqual(['SUPPORT_FORWARD_TO is missing'])
  expect(about({ RESEND_WEBHOOK_SECRET: 'nope', SUPPORT_FORWARD_TO: 'me' })).toHaveLength(2)
  expect(
    about({
      RESEND_WEBHOOK_SECRET: 'whsec_x',
      SUPPORT_FORWARD_TO: 'me@example.com',
      RESEND_API_KEY: '',
    }),
  ).toEqual(['RESEND_API_KEY is missing'])
})
