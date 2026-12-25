import { z } from 'zod'
import { scryptSync, timingSafeEqual } from 'node:crypto'
import { TOTP, Secret } from 'otpauth'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { tenant, demoOrg, type Tx } from '../../packages/db'
import { secret, sign, verify } from '../../packages/security'
export const local = process.env.NODE_ENV !== 'production' && !process.env.AUTH_USERS
const key = secret('SESSION_KEY')
const session = z.object({ org: z.uuid(), user: z.string(), expires: z.number() })
export function deny(message = 'Sign in required', statusCode = 401) {
  return Object.assign(Error(message), { statusCode })
}
export function identity(req: FastifyRequest) {
  if (local) return { org: demoOrg, user: 'demo' }
  const [body, mac] = req.headers.cookie?.match(/(?:^|; )chager=([^;]+)/)?.[1]?.split('.') ?? []
  if (!body || !mac || !verify(key, body, mac)) throw deny()
  const value = session.parse(JSON.parse(Buffer.from(body, 'base64url').toString()))
  if (value.expires < Date.now()) throw deny()
  return value
}
export async function authorized<T>(
  req: FastifyRequest,
  action: (tx: Tx, user: string, role: string) => Promise<T>,
  allowed?: string[],
) {
  const { org, user } = identity(req)
  return tenant(org, async (tx) => {
    const [member] = await tx.rows<{ role: string }>(
      'select role from organization_members where user_id=$1',
      [user],
    )
    if (!member || (allowed && !allowed.includes(member.role))) throw deny('Insufficient access', 403)
    return action(tx, user, member.role)
  })
}
export const managers = ['owner', 'admin']
const accounts = z.array(
  z.object({ user: z.string(), org: z.uuid(), salt: z.string(), hash: z.string(), otp: z.string() }),
)
export async function login(app: FastifyInstance) {
  const attempts = new Map<string, { count: number; reset: number }>()
  app.post('/login', async (req, reply) => {
    const input = z
      .object({ user: z.string(), password: z.string().max(512), code: z.string().length(6) })
      .parse(req.body)
    const now = Date.now()
    const account = accounts
      .parse(JSON.parse(process.env.AUTH_USERS ?? '[]'))
      .find((a) => a.user === input.user)
    if (!account) throw deny()
    const last = attempts.get(account.user)
    const info = last && last.reset > now ? last : { count: 0, reset: now + 60000 }
    attempts.set(account.user, info)
    if (++info.count > 6) throw deny('Wait a minute', 429)
    const otp = new TOTP({ secret: Secret.fromBase32(account.otp) })
    if (
      !timingSafeEqual(scryptSync(input.password, account.salt, 32), Buffer.from(account.hash, 'hex')) ||
      otp.validate({ token: input.code, window: 1 }) === null
    )
      throw deny()
    const body = Buffer.from(
      JSON.stringify({ user: account.user, org: account.org, expires: now + 28800000 }),
    ).toString('base64url')
    reply.header(
      'Set-Cookie',
      'chager=' +
        body +
        '.' +
        sign(key, body) +
        '; Secure; HttpOnly; SameSite=Lax; Max-Age=28800; Path=/',
    )
    return { ok: true }
  })
  app.post('/logout', async (_, reply) => {
    reply.header('Set-Cookie', 'chager=; Path=/; HttpOnly; Max-Age=0')
    return { ok: true }
  })
}
