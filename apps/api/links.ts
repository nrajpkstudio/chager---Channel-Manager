import type { z } from 'zod'
import { allow } from '../../packages/cache'
import { secret, sign, verify } from '../../packages/security'
import { deny } from './auth'
export const site = () => process.env.APP_ORIGIN ?? 'http://localhost:3000'
type Purpose = 'signup' | 'reset'
// The purpose is signed too, so a link never works as a session or on another page.
const seal = (purpose: Purpose, body: string) => sign(secret('SESSION_KEY'), purpose + ':' + body)
/** An emailed link carries its own signed details, so nothing is stored until it is used. */
export function sealLink<T extends { expires: number }>(purpose: Purpose, value: T) {
  const body = Buffer.from(JSON.stringify(value)).toString('base64url')
  return body + '.' + seal(purpose, body)
}
export const expired = () =>
  deny('This link is not valid or has expired. Start again to get a new one.', 404)
export function openLink<T extends { expires: number }>(
  purpose: Purpose,
  token: string,
  shape: z.ZodType<T>,
) {
  const [body, mac, extra] = token.split('.')
  if (!body || !mac || extra !== undefined) throw expired()
  if (!verify(secret('SESSION_KEY'), purpose + ':' + body, mac)) throw expired()
  const value = shape.safeParse(JSON.parse(Buffer.from(body, 'base64url').toString())).data
  if (!value || value.expires <= Date.now()) throw expired()
  return value
}
/** For requests made before anyone has signed in. */
export async function limit(name: string, max: number, seconds: number) {
  const allowed = await allow(name, max, seconds).catch(() => {
    throw deny('Temporarily unavailable. Try again in a few minutes.', 503)
  })
  if (!allowed) throw deny('Too many tries. Wait a while and try again.', 429)
}
