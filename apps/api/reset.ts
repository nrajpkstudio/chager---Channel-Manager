import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { audit } from '../../packages/audit'
import { findCredential, tenant, type Credential } from '../../packages/db'
import { log, reason } from '../../packages/log'
import { letter, mailReady, sendMail } from '../../packages/mail'
import { decrypt, secret, sign, type Envelope } from '../../packages/security'
import { randomUUID } from 'node:crypto'
import { deny, hashPassword, origin, revokeUser, validCode } from './auth'
import { canonical } from './invite'
import { expired, limit, openLink, sealLink, site } from './links'
const claims = z.object({ user: z.string(), state: z.string(), expires: z.number() })
/** Changes with the password, so using one link spends every other link sent before it. */
const state = (c: Credential) =>
  sign(secret('SESSION_KEY'), 'password:' + [c.organization_id, c.user_id, c.salt, c.hash].join(':'))
async function sendLink(email: string) {
  const account = await findCredential(email)
  if (!account) return
  const link = sealLink('reset', { user: email, state: state(account), expires: Date.now() + 3600000 })
  await sendMail({
    key: 'reset-' + randomUUID(),
    to: email,
    subject: 'Reset your Guestfrom password',
    ...letter({
      intro: 'Use this link to choose a new password for your Guestfrom account.',
      steps: 'You will need a code from your authenticator app. This link works for 1 hour.',
      button: 'Choose a new password',
      link: site() + '/reset#' + link,
    }),
  })
}
const sendNotice = (email: string) =>
  sendMail({
    key: 'reset-done-' + randomUUID(),
    to: email,
    subject: 'Your Guestfrom password was changed',
    ...letter({
      intro:
        'The password for your Guestfrom account was just changed, and every device was signed out.',
      steps: 'If this was not you, reset your password now and tell the owner of your workspace.',
      button: 'Go to Guestfrom',
      link: site(),
    }),
  })
/** Finishes after the reply, so the time a reply takes never gives away whether an address is known. */
const later = (work: Promise<unknown>) =>
  void work.catch((e: unknown) => log('error', 'reset_email_failed', reason(e)))
export async function reset(app: FastifyInstance) {
  app.post('/reset', async (req) => {
    if (!mailReady()) throw deny('Password reset is not set up yet. Ask your workspace owner.', 503)
    const { email } = z.object({ email: z.string().trim().max(254).pipe(z.email()) }).parse(req.body)
    const user = canonical(email)
    await limit('reset-ip:' + req.ip, 10, 3600)
    await limit('reset:' + user, 3, 3600)
    later(sendLink(user))
    return { ok: true }
  })
  /** The emailed link alone is not enough. A code from the person's own authenticator is always needed. */
  app.post('/reset/accept', async (req) => {
    const input = z
      .object({
        token: z.string().max(2000),
        password: z.string().min(12).max(512),
        code: z.string().length(6),
      })
      .parse(req.body)
    await limit('accept:' + req.ip, 20, 60)
    const link = openLink('reset', input.token, claims)
    const account = await findCredential(link.user)
    if (!account || state(account) !== link.state) throw expired()
    const { organization_id: org, user_id: user } = account
    await limit('reset-code:' + org + ':' + user, 6, 60)
    const { seed } = await decrypt(account.otp as Envelope, org + ':otp:' + user)
    const event = { ...origin(req), actor: user }
    if (!validCode(seed, input.code)) {
      await tenant(org, (tx) => audit(tx, { ...event, action: 'password_reset_failed' }))
      throw deny('Check the authenticator code', 401)
    }
    const { salt, hash } = await hashPassword(input.password)
    await tenant(org, async (tx) => {
      const changed = await tx.rows(
        'update member_credentials set salt=$2,hash=$3 where user_id=$1 and hash=$4 returning user_id',
        [user, salt, hash, account.hash],
      )
      if (!changed.length) throw expired()
      await audit(tx, { ...event, action: 'password_reset' })
    })
    await revokeUser(org, user)
    later(sendNotice(user))
    return { ok: true }
  })
}
