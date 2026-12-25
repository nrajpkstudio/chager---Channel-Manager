import { enqueue } from '../../packages/ari-engine'
import { extendRules } from '../../packages/ari-engine/rules'
import { audit } from '../../packages/audit'
import { tenant } from '../../packages/db'
/** Lets go of holds nobody confirmed in time. */
export const expireHolds = (org: string) =>
  tenant(org, async (tx) => {
    const holds = await tx.rows<{ id: string; type: string; start: string; end: string }>(
      `update reservations set status='cancelled',updated_at=now() where id in (
         select id from reservations where status='hold' and hold_expires_at<=now() order by hold_expires_at limit 200 for update skip locked)
       returning id,unit_type_id type,lower(stay_range) start,upper(stay_range) "end"`,
    )
    for (const h of holds) {
      await enqueue(tx, h.type, h.start, h.end, 'hold_expired')
      await audit(tx, {
        actor: 'worker',
        action: 'hold_expired',
        target: h.id,
        before: { status: 'hold' },
        after: { status: 'cancelled' },
      })
    }
    return holds.length
  })
export const extendSchedules = (org: string) => tenant(org, extendRules)
/** The numbers worth waking someone for, with no guest or tenant content. */
export const signals = (org: string) =>
  tenant(org, (tx) =>
    tx.one<{
      queue_age: number
      queued: number
      failed_deliveries: number
      unmapped: number
      failed_webhooks: number
      webhook_age: number
      failed_messages: number
      overbooked: number
      high_alerts: number
      sync_lag: number | null
    }>(
      `select (select coalesce(extract(epoch from now()-min(created_at)),0)::int from ari_outbox where status in ('pending','queued','processing')) queue_age,
        (select count(*)::int from ari_outbox where status in ('pending','queued','processing')) queued,
        (select count(*)::int from ari_deliveries where status='failed' and resolved_at is null) failed_deliveries,
        (select count(*)::int from ari_deliveries where status='unmapped' and resolved_at is null) unmapped,
        (select count(*)::int from webhook_inbox where status='failed') failed_webhooks,
        (select coalesce(extract(epoch from now()-min(created_at)),0)::int from webhook_inbox where status in ('received','processing')) webhook_age,
        (select count(*)::int from messages where status='failed') failed_messages,
        (select count(*)::int from reservations where status='overbooked') overbooked,
        (select count(*)::int from staff_alerts where severity='high' and acknowledged_at is null) high_alerts,
        (select extract(epoch from now()-max(processed_at))::int from ari_outbox where status='completed') sync_lag`,
    ),
  )
/** Between one and five in the morning where the hotel is. */
export const night = async (org: string) =>
  (
    await tenant(org, (tx) =>
      tx.one<{ quiet: boolean }>(
        'select extract(hour from now() at time zone timezone) between 1 and 4 quiet from organizations',
      ),
    )
  ).quiet
