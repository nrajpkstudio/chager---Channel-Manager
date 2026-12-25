import { api, credentials } from '@chager/shared'
import { z } from 'zod'
import { scryptSync, timingSafeEqual } from 'node:crypto'
import { TOTP, Secret } from 'otpauth'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { tenant, demoOrg, type Tx } from '../../packages/db'
import { secret, sign, verify } from '../../packages/security'
export const local = process.env.NODE_ENV !== 'production' && !process.env.AUTH_USERS
const key = secret('SESSION_KEY')
const session = z.object({
  org: z.uuid(),
  user: z.string(),
  expires: z.number(),
  demo: z.boolean().optional(),
})
export function deny(message = 'Sign in required', statusCode = 401) {
  return Object.assign(Error(message), { statusCode })
}
export function identity(req: FastifyRequest) {
  const auth = req.headers.authorization
  if (local && !auth) return { org: demoOrg, user: 'demo' }
  const token =
    auth !== undefined
      ? auth.match(/^Bearer (\S+)$/i)?.[1]
      : req.headers.cookie?.match(/(?:^|; )chager=([^;]+)/)?.[1]
  const [body, mac, extra] = token?.split('.') ?? []
  if (!body || !mac || extra !== undefined || !verify(key, body, mac)) throw deny()
  const value = session.parse(JSON.parse(Buffer.from(body, 'base64url').toString()))
  if (value.expires <= Date.now() || Boolean(value.demo) !== local) throw deny()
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
  function authenticate(input: z.infer<typeof credentials>) {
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
    return { user: account.user, org: account.org }
  }
  function issue(identity: { user: string; org: string; demo?: boolean }) {
    const expires = Date.now() + 28800000
    const body = Buffer.from(JSON.stringify({ ...identity, expires })).toString('base64url')
    return { token: body + '.' + sign(key, body), expires }
  }
  app.post(api.login.path, async (req) => {
    const input = api.login.input.parse(req.body)
    if ('demo' in input) {
      if (!local) throw deny()
      return issue({ user: 'demo', org: demoOrg, demo: true })
    }
    return issue(authenticate(input))
  })
  app.post(api.push.path, async (req) => {
    if (!req.headers.authorization) throw deny()
    return authorized(req, async (tx, user) => {
      const { token, platform, remove } = api.push.input.parse(req.body)
      if (remove)
        await tx.rows('delete from mobile_push_tokens where token=$1 and user_id=$2', [token, user])
      else
        await tx.rows(
          `insert into mobile_push_tokens(user_id,token,platform) values($1,$2,$3)
         on conflict(organization_id,token) do update set user_id=excluded.user_id,platform=excluded.platform,updated_at=now()`,
          [user, token, platform],
        )
      return { ok: true }
    })
  })
  app.post('/login', async (req, reply) => {
    const { token } = issue(authenticate(credentials.parse(req.body)))
    reply.header(
      'Set-Cookie',
      'chager=' + token + '; Secure; HttpOnly; SameSite=Lax; Max-Age=28800; Path=/',
    )
    return { ok: true }
  })
  app.post('/logout', async (_, reply) => {
    reply.header('Set-Cookie', 'chager=; Path=/; HttpOnly; Max-Age=0')
    return { ok: true }
  })
}
