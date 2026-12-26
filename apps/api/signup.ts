import { api, currencies } from '@guestfrom/shared'
import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { audit } from '../../packages/audit'
import { peek, put } from '../../packages/cache'
import { tenant } from '../../packages/db'
import { letter, mailReady, sendMail } from '../../packages/mail'
import { decrypt, type Envelope } from '../../packages/security'
import { authenticator, deny, hashPassword, hasAccount, origin, validCode } from './auth'
import { canonical } from './invite'
import { limit, openLink, sealLink, site } from './links'
const day = 86400
const isOpen = () => process.env.SIGN_UP === 'open'
const claims = z.object({
  org: z.uuid(),
  email: z.string(),
  business: z.string(),
  currency: z.string(),
  timezone: z.string(),
  expires: z.number(),
})
function zone(name = 'UTC') {
  try {
    return new Intl.DateTimeFormat('en', { timeZone: name }).resolvedOptions().timeZone
  } catch {
    return 'UTC'
  }
}
export async function signup(app: FastifyInstance) {
  const names = new Intl.DisplayNames('en', { type: 'currency' })
  app.get(api.signup.path, async () => ({
    open: isOpen(),
    url: site() + '/signup',
    reset: mailReady() ? site() + '/reset' : null,
    currencies: currencies.map((code) => ({ code, name: names.of(code) ?? code })),
  }))
  app.post(api.signup.path, async (req) => {
    if (!isOpen()) throw deny('Sign-up is not open', 404)
    const input = api.signup.input.parse(req.body)
    const email = canonical(input.email)
    await limit('signup-ip:' + req.ip, 10, 3600)
    await limit('signup:' + email, 3, 3600)
    const org = randomUUID()
    // The reply never says whether an address is known. Only the person who reads its mail finds out.
    const sent = await ((await hasAccount(email))
      ? sendMail({
          key: 'signup-' + org,
          to: email,
          subject: 'You already have a Guestfrom account',
          ...letter({
            intro: 'Someone, probably you, tried to sign up with this email. It already has an account.',
            steps:
              'Sign in with this email, your password and a code from your authenticator app. If you forgot your password, you can reset it there.',
            button: 'Sign in',
            link: site(),
          }),
        })
      : sendMail({
          key: 'signup-' + org,
          to: email,
          subject: 'Confirm your email for Guestfrom',
          ...letter({
            intro: `Confirm this email to create the ${input.business} workspace on Guestfrom.`,
            steps:
              'You will choose a password and connect an authenticator app. This link works for 1 day.',
            button: 'Confirm and continue',
            link:
              site() +
              '/signup#' +
              sealLink('signup', {
                org,
                email,
                business: input.business,
                currency: input.currency,
                timezone: zone(input.timezone),
                expires: Date.now() + day * 1000,
              }),
          }),
        }))
    if (!sent) throw deny('We could not send the email. Try again in a few minutes.', 503)
    return { ok: true }
  })
  /**
   * Called twice with the same link: first to receive an authenticator secret,
   * then with a password and a code from it. The workspace and its owner are created together, or not at all.
   */
  app.post('/signup/accept', async (req) => {
    if (!isOpen()) throw deny('Sign-up is not open', 404)
    const input = z
      .object({
        token: z.string().max(2000),
        password: z.string().min(12).max(512).optional(),
        code: z.string().length(6).optional(),
      })
      .parse(req.body)
    await limit('accept:' + req.ip, 20, 60)
    const { org, email, business, currency, timezone } = openLink('signup', input.token, claims)
    const finished = () => deny('This account is already set up. Sign in instead.', 409)
    const exists = await tenant(org, (tx) => tx.rows('select id from organizations'))
    if (exists.length) throw finished()
    const pending = 'signup:' + org,
      context = org + ':otp:' + email
    if (!input.password || !input.code) {
      const { otpauth, sealed } = await authenticator(email, context)
      await put(pending, sealed, 3600)
      return { otpauth, user: email, workspace: business }
    }
    await limit('accept:' + org, 6, 60)
    const otp = (await peek(pending)) as Envelope | null
    if (!otp) throw deny('Open the link in your email again to restart the authenticator setup', 409)
    const { seed } = await decrypt(otp, context)
    if (!validCode(seed, input.code)) throw deny('Check the authenticator code', 401)
    const { salt, hash } = await hashPassword(input.password)
    const slug = business
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .slice(0, 40)
    await tenant(org, async (tx) => {
      await tx.rows(
        `insert into organizations(id,name,slug,default_currency,timezone)
         values($1,$2,$3,$4,coalesce((select name from pg_timezone_names where name=$5),'UTC'))`,
        [org, business, slug + '-' + org, currency, timezone],
      )
      await tx.rows("insert into organization_members(user_id,role) values($1,'owner')", [email])
      await tx.rows('insert into member_credentials(user_id,salt,hash,otp) values($1,$2,$3,$4)', [
        email,
        salt,
        hash,
        otp,
      ])
      await audit(tx, {
        ...origin(req),
        actor: email,
        action: 'organization_created',
        after: { business, currency },
      })
    }).catch((e: { code?: string }) => {
      if (e.code === '23505') throw finished()
      throw e
    })
    return { ok: true }
  })
}
