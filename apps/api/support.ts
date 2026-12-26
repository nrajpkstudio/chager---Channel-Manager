import { createHmac, timingSafeEqual } from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'
import { z } from 'zod'
import { log } from '../../packages/log'
import { escapeHtml, sendMail } from '../../packages/mail'
import { deny } from './auth'
const tolerance = 300000
const addresses = z.array(z.string()).nullish()
const event = z.object({ type: z.string(), data: z.unknown() })
const arrival = z.object({ email_id: z.uuid() })
const message = z.object({
  from: z.string(),
  to: addresses,
  cc: addresses,
  bcc: addresses,
  received_for: addresses,
  reply_to: addresses,
  subject: z.string().nullish(),
  text: z.string().nullish(),
  html: z.string().nullish(),
  headers: z.record(z.string(), z.unknown()).nullish(),
  authentication: z.object({ dmarc: z.string().nullish() }).nullish(),
  attachments: z.array(z.unknown()).nullish(),
})
const files = z.object({
  data: z.array(
    z.object({
      filename: z.string().nullish(),
      content_id: z.string().nullish(),
      download_url: z.url(),
    }),
  ),
})
/** Resend signs the ID, the time and the exact body. During a rotation it sends several signatures. */
function signed(raw: string, headers: IncomingHttpHeaders, secret: string) {
  const { 'svix-id': id, 'svix-timestamp': stamp, 'svix-signature': signatures } = headers
  if (typeof id !== 'string' || typeof stamp !== 'string' || typeof signatures !== 'string') return false
  if (!(Math.abs(Date.now() - Number(stamp) * 1000) <= tolerance)) return false
  const expected = createHmac('sha256', Buffer.from(secret.replace(/^whsec_/, ''), 'base64'))
    .update(`${id}.${stamp}.${raw}`)
    .digest()
  return signatures.split(' ').some((item) => {
    const [version, value = ''] = item.split(',')
    const actual = Buffer.from(value, 'base64')
    return version === 'v1' && actual.length === expected.length && timingSafeEqual(actual, expected)
  })
}
async function read<T>(path: string, shape: z.ZodType<T>) {
  const response = await fetch('https://api.resend.com/emails/receiving/' + path, {
    headers: { Authorization: 'Bearer ' + process.env.RESEND_API_KEY },
    signal: AbortSignal.timeout(5000),
  })
  if (response.ok) return shape.parse(await response.json())
  log('error', 'support_mail_unreadable', { status: response.status })
  throw deny('Try again later', 503)
}
/** Resend keeps mail to the support address but tells nobody, so each email is passed to a mailbox someone reads. */
export async function supportMail(raw: string, headers: IncomingHttpHeaders) {
  const { RESEND_WEBHOOK_SECRET: secret, SUPPORT_FORWARD_TO: to, APP_ORIGIN: site } = process.env
  if (!secret || !to || !site) throw deny('Not found', 404)
  if (!signed(raw, headers, secret)) throw deny('Invalid signature')
  const { type, data } = event.parse(JSON.parse(raw))
  if (type !== 'email.received') return { received: true }
  const id = arrival.parse(data).email_id
  const support = 'support@' + new URL(site).hostname
  const mail = await read(id + '?html_format=cid', message)
  const names = [mail.to, mail.cc, mail.bcc, mail.received_for].flatMap((list) => list ?? [])
  // Mail from the support address itself would go round in circles.
  if (mail.from.toLowerCase() === support || !names.some((name) => name.toLowerCase() === support))
    return { received: true }
  const attached = mail.attachments?.length ? await read(id + '/attachments?limit=100', files) : null
  const sender = typeof mail.headers?.from === 'string' ? mail.headers.from : mail.from
  // Forwarding signs the email as ours, which hides the warning a mailbox would otherwise show.
  const notes = [
    'From: ' + sender,
    ...(mail.authentication?.dmarc === 'pass'
      ? []
      : ['This sender could not be confirmed. Be careful with links and attachments.']),
  ]
  const sent = await sendMail({
    key: 'support:' + id,
    from: `Guestfrom support <${support}>`,
    to,
    reply_to: mail.reply_to?.length ? mail.reply_to : [mail.from],
    subject: mail.subject || '(no subject)',
    text: [...notes, mail.text ?? ''].join('\n\n').trimEnd(),
    html: mail.html ? notes.map((note) => `<p>${escapeHtml(note)}</p>`).join('') + mail.html : undefined,
    attachments: attached?.data.map((file) => ({
      filename: file.filename || 'attachment',
      path: file.download_url,
      content_id: file.content_id ?? undefined,
    })),
  })
  // Resend delivers the event again after a failure.
  if (!sent) throw deny('Try again later', 503)
  return { received: true }
}
