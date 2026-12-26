import { assertNoTransaction } from '../db'
import { log, reason } from '../log'
export type Mail = {
  to: string
  subject: string
  text: string
  html?: string
  key: string
  from?: string
  reply_to?: string[]
  attachments?: { filename: string; path: string; content_id?: string }[]
}
export const mailReady = () => !!process.env.RESEND_API_KEY && !!process.env.MAIL_FROM
const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }
export const escapeHtml = (text: string) => text.replace(/[&<>"]/g, (c) => entities[c])
type Letter = { intro: string; steps: string; button: string; link: string }
/** Every email has the same shape: why it came, what to do, one button. */
export function letter({ intro, steps, button, link }: Letter) {
  const ignore = 'If you did not expect this, you can ignore this email.'
  return {
    text: [intro, steps, link, ignore].join('\n\n'),
    html: `<!doctype html><html lang="en"><body style="margin:0;background:#fafafa;padding:32px 16px;font:16px/1.5 -apple-system,'Segoe UI',Roboto,sans-serif;color:#182332"><div style="max-width:480px;margin:auto;background:#fff;border:1px solid #e6e8eb;border-radius:12px;padding:32px"><p style="margin:0 0 24px;font-size:20px;font-weight:700;color:#11675d">Guestfrom</p><p>${escapeHtml(intro)}</p><p>${escapeHtml(steps)}</p><p style="margin:28px 0"><a href="${link}" style="background:#11675d;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:600">${button}</a></p><p style="font-size:13px;color:#5b6572">If the button does not work, open this link:<br><a href="${link}" style="color:#11675d;word-break:break-all">${link}</a></p><p style="font-size:13px;color:#5b6572">${ignore}</p></div></body></html>`,
  }
}
/** Reports whether the provider took the email. The key stops a retry from sending it twice. */
export async function sendMail({ key, ...mail }: Mail) {
  if (!mailReady()) return false
  assertNoTransaction()
  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + process.env.RESEND_API_KEY,
        'Content-Type': 'application/json',
        'Idempotency-Key': key,
      },
      body: JSON.stringify({ from: process.env.MAIL_FROM, ...mail }),
      signal: AbortSignal.timeout(10000),
    })
    if (!response.ok) log('error', 'mail_refused', { status: response.status, key })
    return response.ok
  } catch (error) {
    log('error', 'mail_failed', { key, ...reason(error) })
    return false
  }
}
