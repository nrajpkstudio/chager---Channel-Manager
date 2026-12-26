import type { Tx } from '../../packages/db'
import type { Call } from '../../packages/adapters/http'
/** One row per provider request, so a slow or rejected call can be traced with its correlation ID. */
export async function logCalls(
  tx: Tx,
  direction: string,
  connection: string,
  calls: Call[],
  { attempt = 0, delivery, detail }: { attempt?: number; delivery?: string; detail?: object } = {},
) {
  for (const c of calls)
    await tx.rows(
      `insert into sync_audit_logs(channel_connection_id,direction,http_status,latency_ms,request_payload,correlation_id,retry_count,method,path,delivery_id,response_payload)
       values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        connection,
        direction,
        c.status,
        Math.round(c.ms),
        detail,
        c.correlation,
        attempt,
        c.method,
        c.path,
        delivery,
        c.tasks?.length ? { tasks: c.tasks } : null,
      ],
    )
}
