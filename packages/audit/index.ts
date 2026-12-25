import type { Tx } from '../db'
import { redact } from '../log'
export interface Origin {
  ip?: string
  agent?: string
}
interface Entry extends Origin {
  actor: string
  action: string
  target?: string | null
  before?: unknown
  after?: unknown
  detail?: object
}
type Fields = Record<string, unknown>
const isRecord = (v: unknown): v is Fields => typeof v === 'object' && v !== null && !Array.isArray(v)
/** Keeps only what changed, with personal values and secrets already removed. */
export function changes(before: unknown, after: unknown) {
  if (!isRecord(before) || !isRecord(after)) return [redact(before ?? null), redact(after ?? null)]
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
    (k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]),
  )
  const pick = (from: Fields) => redact(Object.fromEntries(keys.map((k) => [k, from[k] ?? null])))
  return [pick(before), pick(after)]
}
export async function audit(tx: Tx, e: Entry) {
  const [before, after] = changes(e.before, e.after)
  await tx.rows(
    `insert into audit_events(actor,action,target_id,detail,ip,user_agent,before,after) values($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      e.actor,
      e.action,
      e.target ?? null,
      e.detail ? redact(e.detail) : null,
      e.ip ?? null,
      e.agent?.slice(0, 300) ?? null,
      before === null ? null : JSON.stringify(before),
      after === null ? null : JSON.stringify(after),
    ],
  )
}
/** One open alert per subject, however often the cause repeats. */
export async function alert(
  tx: Tx,
  severity: 'high' | 'normal',
  kind: string,
  subject: string,
  message: string,
) {
  await tx.rows(
    `insert into staff_alerts(severity,kind,subject,message) values($1,$2,$3,$4)
     on conflict (organization_id,kind,subject) where acknowledged_at is null do update set message=excluded.message,severity=excluded.severity`,
    [severity, kind, subject, message],
  )
}
export async function resolveAlert(tx: Tx, kind: string, subject: string, by: string) {
  await tx.rows(
    'update staff_alerts set acknowledged_at=now(),acknowledged_by=$3 where kind=$1 and subject=$2 and acknowledged_at is null',
    [kind, subject, by],
  )
}
