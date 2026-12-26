import { z } from 'zod'
export type Env = Record<string, string | undefined>
export const demoOrg = 'a1111111-1111-4111-8111-111111111111'
export const production = (env: Env = process.env) => env.NODE_ENV === 'production'
const key = (value: string) => Buffer.from(value, 'base64').length === 32
const local = (value: string) =>
  ['localhost', '127.0.0.1', '[::1]', ''].includes(URL.parse(value)?.hostname ?? '')
export function productionProblems(env: Env, service: 'api' | 'worker'): string[] {
  if (!production(env)) return []
  const problems: string[] = []
  const need = (name: string, valid: (value: string) => boolean, rule: string) => {
    const value = env[name]
    if (!value) problems.push(name + ' is missing')
    else if (!valid(value)) problems.push(name + ' ' + rule)
  }
  need('SESSION_KEY', key, 'must encode 32 random bytes as base64')
  need('WEBHOOK_SECRET', key, 'must encode 32 random bytes as base64')
  if (env.SESSION_KEY && env.SESSION_KEY === env.WEBHOOK_SECRET)
    problems.push('SESSION_KEY and WEBHOOK_SECRET must differ')
  need(
    'ORG_IDS',
    (v) =>
      v === 'all' ||
      v.split(',').every((id) => z.uuid().safeParse(id.trim()).success && id.trim() !== demoOrg),
    'must be all, or list real tenant IDs and never the demo tenant',
  )
  need(
    'DATABASE_URL',
    (v) => /^postgres(ql)?:$/.test(URL.parse(v)?.protocol ?? ''),
    'is not a PostgreSQL URL',
  )
  need('REDIS_URL', (v) => /^rediss?:$/.test(URL.parse(v)?.protocol ?? ''), 'is not a Redis URL')
  for (const name of ['DATABASE_URL', 'REDIS_URL'])
    if (env[name] && local(env[name]) && env.ALLOW_LOOPBACK_SERVICES !== '1')
      problems.push(
        name + ' points at the development default (set ALLOW_LOOPBACK_SERVICES=1 for a local proxy)',
      )
  if (env.KMS_MODE !== 'aws' && env.KMS_MODE !== 'oci') problems.push('KMS_MODE must be aws or oci')
  if (env.KMS_MODE === 'oci')
    need(
      'KMS_ENDPOINT',
      (v) => URL.parse(v)?.protocol === 'https:',
      'must be the https address of the vault',
    )
  if (!env.KMS_KEY_ID) problems.push('KMS_KEY_ID is missing')
  if (service === 'api' && env.SIGN_UP) {
    need('SIGN_UP', (v) => v === 'open', 'must be open, or left out')
    // The worker would never serve a new customer that is missing from a fixed list.
    if (env.ORG_IDS !== 'all') problems.push('ORG_IDS must be all when SIGN_UP is open')
  }
  // Half a setup would silently send nothing.
  const forwards = env.RESEND_WEBHOOK_SECRET || env.SUPPORT_FORWARD_TO
  if (service === 'api' && (env.RESEND_API_KEY || env.MAIL_FROM || env.SIGN_UP || forwards)) {
    need('RESEND_API_KEY', () => true, '')
    need('MAIL_FROM', (v) => /^[^<>]+@[^<>]+$|<[^<>]+@[^<>]+>$/.test(v), 'must contain a sender address')
  }
  if (service === 'api' && forwards) {
    need('RESEND_WEBHOOK_SECRET', (v) => /^whsec_./.test(v), 'must be the signing secret from Resend')
    need('SUPPORT_FORWARD_TO', (v) => z.email().safeParse(v).success, 'must be an email address')
  }
  if (env.CHANNEX_API_KEY)
    need('CHANNEX_URL', (v) => URL.parse(v)?.protocol === 'https:', 'must be an https address')
  // The worker tells Channex where to send bookings.
  if (service === 'api' || env.CHANNEX_API_KEY)
    need(
      'APP_ORIGIN',
      (v) => URL.parse(v)?.protocol === 'https:' && URL.parse(v)?.origin === v,
      'must be an https origin',
    )
  return problems
}
export function enforce(service: 'api' | 'worker') {
  const problems = productionProblems(process.env, service)
  if (!problems.length) return
  for (const problem of problems) console.error('Refusing to start: ' + problem)
  process.exit(1)
}
