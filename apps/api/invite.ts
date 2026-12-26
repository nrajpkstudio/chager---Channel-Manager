import { createHash, randomBytes } from 'node:crypto'
import { z } from 'zod'
import type { Tx } from '../../packages/db'
import { letter, sendMail } from '../../packages/mail'
export const digest = (value: string) => createHash('sha256').update(value).digest('hex')
/** People type their address with any capitals, so an email is always stored and looked up in lower case. */
export const canonical = (user: string) => {
  const name = user.trim()
  return name.includes('@') ? name.toLowerCase() : name
}
type Invite = { user: string; role: string; properties?: string[]; by: string }
export async function createInvite(tx: Tx, { user, role, properties = [], by }: Invite) {
  const token = randomBytes(32).toString('base64url')
  const row = await tx.one<{ id: string; expires: Date }>(
    `insert into member_invites(user_id,role,properties,token_hash,invited_by,expires_at) values($1,$2,$3,$4,$5,now()+interval '3 days') returning id,expires_at expires`,
    [user, role, properties, digest(token), by],
  )
  const { name } = await tx.one<{ name: string }>('select name from organizations')
  // Shown once. Only its hash is stored, and the tenant travels with it so it can be looked up safely.
  return { ...row, user, role, workspace: name, token: tx.org + '.' + token }
}
/** Call after the invitation is committed. Without a delivered email the link has to be passed on by hand. */
export async function deliverInvite(invite: Awaited<ReturnType<typeof createInvite>>) {
  const { id, expires, user, role, workspace, token } = invite
  // Browsers never send what follows #, so the token stays out of web server logs. The mail provider still sees it.
  const link = (process.env.APP_ORIGIN ?? 'http://localhost:3000') + '/join#' + token
  const emailed =
    z.email().safeParse(user).success &&
    (await sendMail({
      key: 'invite-' + id,
      to: user,
      subject: `Join ${workspace} on Guestfrom`,
      ...letter({
        intro: `You have been invited to join ${workspace} on Guestfrom as ${role.replaceAll('_', ' ')}.`,
        steps:
          'Choose a password and connect an authenticator app to finish. This link works for 3 days.',
        button: 'Set up my account',
        link,
      }),
    }))
  return { id, expires, token, link, emailed }
}
