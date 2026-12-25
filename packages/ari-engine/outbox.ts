import type { Tx } from '../db'
/** Closes failed batches and alerts once nothing behind them still needs attention. */
export async function settle(tx: Tx, by: string) {
  await tx.rows(
    `update ari_outbox o set status='superseded' where o.status='failed' and o.job_id is not null
     and not exists(select from ari_deliveries d where d.job_id=o.job_id and d.status='failed' and d.resolved_at is null)`,
  )
  await tx.rows(
    `update staff_alerts a set acknowledged_at=now(),acknowledged_by=$1 where a.kind='delivery_failed' and a.acknowledged_at is null
     and not exists(select from ari_deliveries d where d.channel_connection_id::text=a.subject and d.status='failed' and d.resolved_at is null)`,
    [by],
  )
  await tx.rows(
    `update staff_alerts set acknowledged_at=now(),acknowledged_by=$1 where kind='webhook_failed' and acknowledged_at is null
     and not exists(select from webhook_inbox where status='failed')`,
    [by],
  )
}
