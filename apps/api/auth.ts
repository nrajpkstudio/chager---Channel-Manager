import { api, credentials } from '@guestfrom/shared'
import { z } from 'zod'
import { randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import { TOTP, Secret } from 'otpauth'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { audit, type Origin } from '../../packages/audit'
import { allow, cache } from '../../packages/cache'
import { production } from '../../packages/config'
import { tenant, demoOrg, findCredential, type Tx } from '../../packages/db'
import { decrypt, encrypt, secret, sign, verify, type Envelope } from '../../packages/security'
import { canonical } from './invite'
export const local = () => !production() && !process.env.AUTH_USERS
const lifetime = 28800
const session = z.strictObject({
  org: z.uuid(),
  user: z.string(),
  sid: z.uuid(),
  issued: z.number(),
  expires: z.number(),
})
type Session = z.infer<typeof session>
export function deny(message = 'Sign in required', statusCode = 401) {
  return Object.assign(Error(message), { statusCode })
}
/** Signs a new session. Only call this after the person has proved who they are. */
export function issue(identity: { user: string; org: string }) {
  const issued = Date.now(),
    expires = issued + lifetime * 1000
  const body = Buffer.from(
    JSON.stringify({ ...identity, sid: randomUUID(), issued, expires } satisfies Session),
  ).toString('base64url')
  return { token: body + '.' + sign(secret('SESSION_KEY'), body), expires }
}
const sessionKey = (sid: string) => 'revoked:session:' + sid
const userKey = (org: string, user: string) => 'revoked:user:' + org + ':' + user
export const revokeSession = (s: Session) => cache().set(sessionKey(s.sid), '1', 'EX', lifetime)
/** Ends every session a person has, on every instance. */
export const revokeUser = (org: string, user: string) =>
  cache().set(userKey(org, user), String(Date.now()), 'EX', lifetime)
async function current(req: FastifyRequest): Promise<Session> {
  const auth = req.headers.authorization
  const token =
    auth !== undefined
      ? auth.match(/^Bearer (\S+)$/i)?.[1]
      : req.headers.cookie?.match(/(?:^|; )guestfrom=([^;]+)/)?.[1]
  const [body, mac, extra] = token?.split('.') ?? []
  if (!body || !mac || extra !== undefined || !verify(secret('SESSION_KEY'), body, mac)) throw deny()
  const value = session.safeParse(JSON.parse(Buffer.from(body, 'base64url').toString())).data
  if (!value || value.expires <= Date.now()) throw deny()
  // If the revocation list cannot be read, nobody gets the benefit of the doubt.
  const [ended, since] = await cache()
    .mget(sessionKey(value.sid), userKey(value.org, value.user))
    .catch(() => {
      throw deny('Sign-in is temporarily unavailable', 503)
    })
  if (ended || (since && value.issued <= Number(since))) throw deny()
  return value
}
export async function identity(req: FastifyRequest) {
  if (local() && !req.headers.authorization) return { org: demoOrg, user: 'demo' }
  return current(req)
}
export const origin = (req: FastifyRequest): Origin => ({
  ip: req.ip,
  agent: req.headers['user-agent'],
})
export async function authorized<T>(
  req: FastifyRequest,
  action: (tx: Tx, user: string, role: string, from: Origin) => Promise<T>,
  allowed?: string[],
) {
  const { org, user } = await identity(req)
  return tenant(org, async (tx) => {
    const [member] = await tx.rows<{ role: string }>(
      'select role from organization_members where user_id=$1',
      [user],
    )
    if (!member || (allowed && !allowed.includes(member.role))) throw deny('Insufficient access', 403)
    return action(tx, user, member.role, origin(req))
  })
}
export const managers = ['owner', 'admin']
const accounts = z.array(
  z.object({ user: z.string(), org: z.uuid(), salt: z.string(), hash: z.string(), otp: z.string() }),
)
const derive = promisify<string, string, number, Buffer>(scrypt)
export async function hashPassword(password: string) {
  const salt = randomBytes(16).toString('hex')
  return { salt, hash: (await derive(password, salt, 32)).toString('hex') }
}
export const validCode = (seed: string, code: string) =>
  new TOTP({ secret: Secret.fromBase32(seed) }).validate({ token: code, window: 1 }) !== null
/** A new authenticator secret: the link a phone scans, and the sealed copy to keep. */
export async function authenticator(user: string, context: string) {
  const key = new Secret({ size: 20 })
  return {
    otpauth: new TOTP({ issuer: 'Guestfrom', label: user, secret: key }).toString(),
    sealed: await encrypt({ seed: key.base32 }, context),
  }
}
const configuredAccount = (user: string) =>
  accounts.parse(JSON.parse(process.env.AUTH_USERS || '[]')).find((a) => a.user === user)
export const hasAccount = async (user: string) =>
  configuredAccount(user) !== undefined || (await findCredential(user)) !== undefined
async function find(input: string) {
  const configured = configuredAccount(input)
  if (configured) return configured
  const user = canonical(input)
  const row = await findCredential(user)
  if (!row) return
  const org = row.organization_id
  const { seed } = await decrypt(row.otp as Envelope, org + ':otp:' + user)
  return { user, org, salt: row.salt, hash: row.hash, otp: seed }
}
async function authenticate(req: FastifyRequest, input: z.infer<typeof credentials>) {
  const account = await find(input.user)
  const limits = await Promise.all([
    allow(
      'login:' + (account ? account.org + ':' + account.user : canonical(input.user).slice(0, 200)),
      6,
      60,
    ),
    allow('login-ip:' + req.ip, 30, 60),
  ]).catch(() => {
    throw deny('Sign-in is temporarily unavailable', 503)
  })
  // Unknown accounts cost the same time as real ones, so sign-in never reveals who exists.
  const hash = await derive(input.password, account?.salt ?? 'unknown', 32)
  const valid =
    account !== undefined &&
    timingSafeEqual(hash, Buffer.from(account.hash, 'hex')) &&
    validCode(account.otp, input.code)
  const allowed = limits.every(Boolean)
  if (account)
    await tenant(account.org, (tx) =>
      audit(tx, {
        ...origin(req),
        actor: account.user,
        action: !allowed ? 'login_throttled' : valid ? 'login' : 'login_failed',
      }),
    )
  if (!allowed) throw deny('Wait a minute', 429)
  if (!valid) throw deny()
  return { user: account.user, org: account.org }
}
// Safari refuses Secure cookies on http://localhost, so only production, which is always HTTPS, sets it.
const cookie = (value: string, age: number) =>
  `guestfrom=${value}; ${production() ? 'Secure; ' : ''}HttpOnly; SameSite=Strict; Max-Age=${age}; Path=/`
export async function login(app: FastifyInstance) {
  app.post(api.login.path, async (req) => {
    return issue(await authenticate(req, api.login.input.parse(req.body)))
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
    const { token } = issue(await authenticate(req, credentials.parse(req.body)))
    reply.header('Set-Cookie', cookie(token, lifetime))
    return { ok: true }
  })
  app.post('/logout', async (req, reply) => {
    reply.header('Set-Cookie', cookie('', 0))
    const { endpoint } = z.object({ endpoint: z.string().max(2000).optional() }).parse(req.body ?? {})
    const signedIn = await current(req).catch((e: { statusCode?: number }) => {
      if (e.statusCode === 503) throw e
    })
    if (!signedIn) return { ok: true }
    await revokeSession(signedIn)
    await tenant(signedIn.org, async (tx) => {
      // This browser stops receiving alerts meant for the person who just left it.
      if (endpoint)
        await tx.rows('delete from subscriptions where endpoint=$1 and user_id=$2', [
          endpoint,
          signedIn.user,
        ])
      await audit(tx, { ...origin(req), actor: signedIn.user, action: 'logout' })
    })
    return { ok: true }
  })
}
