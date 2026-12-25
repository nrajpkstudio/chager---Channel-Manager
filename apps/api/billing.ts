import type { Tx } from '../../packages/db'
import { deny } from './auth'
// Past due keeps working while Stripe retries the card. Guests in house are never affected by any of these.
const suspended = ['canceled', 'unpaid', 'paused', 'incomplete_expired']
export async function requireBilling(tx: Tx) {
  const { status } = await tx.one<{ status: string }>('select billing_status status from organizations')
  if (suspended.includes(status)) throw deny('Restore the subscription to add more', 402)
}
/** Members and open invitations both hold a seat. The row lock stops two invitations taking the last one. */
export async function requireSeat(tx: Tx) {
  await requireBilling(tx)
  const { seats } = await tx.one<{ seats: number | null }>(
    'select seat_limit seats from organizations for update',
  )
  if (seats === null) return
  const { used } = await tx.one<{ used: number }>(
    'select (select count(*) from organization_members)::int+(select count(*) from member_invites where accepted_at is null and expires_at>now())::int used',
  )
  if (used >= seats) throw deny('Every seat on this plan is in use', 402)
}
