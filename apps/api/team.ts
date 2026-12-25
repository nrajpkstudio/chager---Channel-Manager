import { timingSafeEqual } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { role, roles } from '@guestfrom/shared'
import { audit } from '../../packages/audit'
import { allow } from '../../packages/cache'
import { tenant, type Tx } from '../../packages/db'
import { mailReady } from '../../packages/mail'
import { decrypt, type Envelope } from '../../packages/security'
import {
  authenticator,
  authorized,
  deny,
  hashPassword,
  identity,
  managers,
  origin,
  revokeUser,
  validCode,
} from './auth'
import { requireBilling, requireSeat } from './billing'
import { canonical, createInvite, deliverInvite, digest } from './invite'
const user = z.string().trim().min(3).max(200)
const properties = z.array(z.uuid()).max(500).default([])
/** Admins run the team, but only an owner may create, change or remove an owner. */
function guard(actor: string, ...affected: string[]) {
  if (actor !== 'owner' && affected.includes('owner')) throw deny('Only an owner can manage owners', 403)
}
async function assignProperties(tx: Tx, id: string, list: string[]) {
  await tx.rows('delete from member_properties where user_id=$1', [id])
  await tx.rows('insert into member_properties(user_id,property_id) select $1,unnest($2::uuid[])', [
    id,
    list,
  ])
}
async function member(tx: Tx, id: string) {
  // Locks every owner row, so two owners cannot demote each other at the same moment.
  const owners = await tx.rows<{ user_id: string }>(
    "select user_id from organization_members where role='owner' order by user_id for update",
  )
  const m = await tx.one<{ role: string }>(
    'select role from organization_members where user_id=$1 for update',
    [id],
  )
  return { ...m, last: owners.length === 1 && owners[0].user_id === id }
}
export async function team(app: FastifyInstance) {
  app.get('/team', async (req) =>
    authorized(
      req,
      async (tx, _actor, mine) => ({
        roles: roles.filter((r) => mine === 'owner' || r !== 'owner'),
        members: await tx.rows(
          `select m.user_id "user",m.role,m.created_at since,coalesce(array_agg(p.property_id) filter(where p.property_id is not null),'{}') properties
           from organization_members m left join member_properties p on p.user_id=m.user_id group by m.id order by m.created_at`,
        ),
        invites: await tx.rows(
          'select id,user_id "user",role,expires_at expires from member_invites where accepted_at is null and expires_at>now() order by created_at',
        ),
        properties: await tx.rows('select id,name from properties order by name'),
        mail: mailReady(),
        ...(await tx.one('select seat_limit seats from organizations')),
      }),
      managers,
    ),
  )
  app.post('/team/invite', async (req) => {
    const input = z.object({ user: user.transform(canonical), role, properties }).parse(req.body)
    const sender = await identity(req)
    if (!(await allow('invite:' + sender.org + ':' + sender.user, 30, 3600)))
      throw deny('Too many invitations. Try again in an hour', 429)
    const invite = await authorized(
      req,
      async (tx, actor, mine, from) => {
        guard(mine, input.role)
        await tx.rows(
          'delete from member_invites where accepted_at is null and (user_id=$1 or expires_at<=now())',
          [input.user],
        )
        await requireSeat(tx)
        if ((await tx.rows('select id from organization_members where user_id=$1', [input.user])).length)
          throw deny('This person is already on the team', 409)
        const created = await createInvite(tx, { ...input, by: actor })
        await audit(tx, {
          ...from,
          actor,
          action: 'member_invited',
          target: input.user,
          after: { role: input.role },
        })
        return created
      },
      managers,
    )
    return deliverInvite(invite)
  })
  app.post('/team/cancel', async (req) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.body)
    return authorized(
      req,
      async (tx, actor, mine, from) => {
        const invite = await tx.one<{ user_id: string; role: string }>(
          'delete from member_invites where id=$1 and accepted_at is null returning user_id,role',
          [id],
        )
        guard(mine, invite.role)
        await audit(tx, { ...from, actor, action: 'member_invite_cancelled', target: invite.user_id })
        return { ok: true }
      },
      managers,
    )
  })
  app.post('/team/role', async (req) => {
    const input = z.object({ user, role, properties: properties.optional() }).parse(req.body)
    const org = await authorized(
      req,
      async (tx, actor, mine, from) => {
        const m = await member(tx, input.user)
        guard(mine, m.role, input.role)
        if (m.last && input.role !== 'owner') throw deny('Every team needs an owner', 409)
        await tx.rows('update organization_members set role=$2 where user_id=$1', [
          input.user,
          input.role,
        ])
        if (input.properties) await assignProperties(tx, input.user, input.properties)
        await audit(tx, {
          ...from,
          actor,
          action: 'member_role',
          target: input.user,
          before: { role: m.role },
          after: { role: input.role },
        })
        return tx.org
      },
      managers,
    )
    await revokeUser(org, input.user)
    return { ok: true }
  })
  app.post('/team/remove', async (req) => {
    const input = z.object({ user }).parse(req.body)
    const org = await authorized(
      req,
      async (tx, actor, mine, from) => {
        const m = await member(tx, input.user)
        guard(mine, m.role)
        if (m.last) throw deny('Every team needs an owner', 409)
        await tx.rows('update units set assigned_housekeeper=null where assigned_housekeeper=$1', [
          input.user,
        ])
        await tx.rows('delete from subscriptions where user_id=$1', [input.user])
        // Credentials, property access and device tokens go with the membership.
        await tx.rows('delete from organization_members where user_id=$1', [input.user])
        await audit(tx, {
          ...from,
          actor,
          action: 'member_removed',
          target: input.user,
          before: { role: m.role },
        })
        return tx.org
      },
      managers,
    )
    await revokeUser(org, input.user)
    return { ok: true }
  })
  /**
   * Called twice with the same invitation: first to receive an authenticator secret,
   * then with a password and a code from it. Only the second call creates the account.
   */
  app.post('/team/accept', async (req) => {
    const input = z
      .object({
        token: z.string().max(200),
        password: z.string().min(12).max(512).optional(),
        code: z.string().length(6).optional(),
      })
      .parse(req.body)
    if (!(await allow('accept:' + req.ip, 20, 60))) throw deny('Wait a minute', 429)
    const [org, token] = input.token.split('.')
    if (!z.uuid().safeParse(org).success || !token) throw deny('This invitation is not valid', 404)
    const invite = await tenant(org, async (tx) => {
      const [row] = await tx.rows<{
        id: string
        user_id: string
        token_hash: string
        otp: Envelope | null
        workspace: string
      }>(
        'select id,user_id,token_hash,otp,(select name from organizations) workspace from member_invites where token_hash=$1 and accepted_at is null and expires_at>now()',
        [digest(token)],
      )
      return row
    })
    if (!invite || !timingSafeEqual(Buffer.from(invite.token_hash), Buffer.from(digest(token))))
      throw deny('This invitation is not valid', 404)
    const context = org + ':otp:' + invite.user_id
    if (!input.password || !input.code) {
      const { otpauth, sealed } = await authenticator(invite.user_id, context)
      await tenant(org, (tx) =>
        tx.one('update member_invites set otp=$2 where id=$1 and accepted_at is null returning id', [
          invite.id,
          sealed,
        ]),
      )
      return {
        otpauth,
        user: invite.user_id,
        workspace: invite.workspace,
      }
    }
    if (!invite.otp) throw deny('Set up the authenticator first', 409)
    if (!(await allow('accept:' + invite.id, 6, 60))) throw deny('Wait a minute', 429)
    const { seed } = await decrypt(invite.otp, context)
    if (!validCode(seed, input.code)) throw deny('Check the authenticator code', 401)
    const { salt, hash } = await hashPassword(input.password)
    await tenant(org, async (tx) => {
      await requireBilling(tx)
      const row = await tx.one<{ role: string; properties: string[]; otp: Envelope }>(
        'update member_invites set accepted_at=now() where id=$1 and accepted_at is null and expires_at>now() returning role,properties,otp',
        [invite.id],
      )
      await tx.rows('insert into organization_members(user_id,role) values($1,$2)', [
        invite.user_id,
        row.role,
      ])
      await tx.rows('insert into member_credentials(user_id,salt,hash,otp) values($1,$2,$3,$4)', [
        invite.user_id,
        salt,
        hash,
        row.otp,
      ])
      await assignProperties(tx, invite.user_id, row.properties)
      await audit(tx, {
        ...origin(req),
        actor: invite.user_id,
        action: 'member_joined',
        after: { role: row.role },
      })
    }).catch((e: { code?: string }) => {
      if (e.code === '23505') throw deny('This name already has an account', 409)
      throw e
    })
    return { ok: true }
  })
}
