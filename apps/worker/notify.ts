import webpush from 'web-push'
import { audit } from '../../packages/audit'
import { assertNoTransaction, tenant } from '../../packages/db'
import { log, reason } from '../../packages/log'
type Target = { endpoint: string; subscription: webpush.PushSubscription }
type Send = (s: webpush.PushSubscription) => Promise<unknown>
export function vapid() {
  const { VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT } = process.env
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY || !VAPID_SUBJECT) return false
  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY)
  return true
}
const deliver: Send = (s) => webpush.sendNotification(s, 'New reservation received', { timeout: 10000 })
/** Tells the people who handle arrivals. Each booking is claimed first, so no restart announces it twice. */
export async function notify(org: string, send: Send = deliver) {
  const targets = await tenant(org, async (tx) => {
    const fresh = await tx.rows<{ id: string }>(
      `select id from reservations r where status in ('confirmed','overbooked') and created_at>now()-interval '10 minutes'
       and not exists(select from audit_events a where a.action='notified' and a.target_id=r.id::text and a.created_at>now()-interval '20 minutes') for update skip locked`,
    )
    if (!fresh.length) return []
    for (const { id } of fresh) await audit(tx, { actor: 'worker', action: 'notified', target: id })
    return tx.rows<Target>(
      `select s.endpoint,s.subscription from subscriptions s join organization_members m on m.user_id=s.user_id where m.role in ('owner','admin','front_desk')`,
    )
  })
  assertNoTransaction()
  for (const t of targets)
    await send(t.subscription).catch(async (e: { statusCode?: number }) => {
      if (e.statusCode === 404 || e.statusCode === 410)
        await tenant(org, (tx) => tx.rows('delete from subscriptions where endpoint=$1', [t.endpoint]))
      else log('warn', 'push_failed', { org, status: e.statusCode, ...reason(e) })
    })
  return targets.length
}
