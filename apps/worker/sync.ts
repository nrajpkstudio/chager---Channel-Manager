import { Queue, Worker } from 'bullmq'
import { trace } from '@opentelemetry/api'
import { adapters, RemoteError, type Adapter, type Delta } from '../../packages/adapters'
import { backoff, record } from '../../packages/adapters/http'
import { currencyDigits, localToday, prices, sellable, shift } from '../../packages/ari-engine'
import { settle } from '../../packages/ari-engine/outbox'
import { alert } from '../../packages/audit'
import { redisUrl } from '../../packages/cache'
import { tenant, type Tx } from '../../packages/db'
import { log, reason } from '../../packages/log'
import { decrypt, type Envelope } from '../../packages/security'
import { logCalls } from './calls'
export type Batch = { ids: string[]; type: string; plan: string | null; start: string; end: string }
type Mapping = {
  id: string
  live: boolean
  channel_code: string
  encrypted_credentials: Envelope
  provider_code: string
  rate_plan_id: string
  external_property_id: string
  external_room_id: string
  external_rate_id: string
  markup_percentage: string
  fixed_fee_addition: string
}
type Delivery = { id: string; status: string; attempts: number }
// Nights with nothing left to sell cannot wait for more changes to arrive.
const urgent = "('capacity_conflict','overbooked')"
const bulk =
  "('manual_sync','markup','reconciliation','rate_override','season_rule','rule_removed','launch')"
const attempts = 5
export async function claim(tx: Tx) {
  const rows = await tx.rows<{
    id: string
    unit_type_id: string
    rate_plan_id: string | null
    start_date: string
    end_date: string
    target_delivery: string | null
  }>(`select * from ari_outbox a where status='pending'
 and (created_at<=now()-interval '2 seconds' or reason in ${urgent})
 and (reason in ${urgent} or not exists(select from ari_outbox b where b.status='pending' and b.unit_type_id=a.unit_type_id and b.rate_plan_id is not distinct from a.rate_plan_id and b.created_at>now()-interval '2 seconds' and b.start_date<=a.end_date+1 and b.end_date>=a.start_date-1))
 order by target_delivery nulls first,unit_type_id,rate_plan_id,start_date,end_date,id limit 1000 for update skip locked`)
  const batches: Batch[] = []
  for (const r of rows) {
    const last = batches.at(-1)
    if (
      last &&
      !r.target_delivery &&
      last.type === r.unit_type_id &&
      last.plan === r.rate_plan_id &&
      shift(last.end, 1) >= r.start_date &&
      r.end_date <= shift(last.start, 729)
    ) {
      last.ids.push(r.id)
      if (r.end_date > last.end) last.end = r.end_date
    } else
      batches.push({
        ids: [r.id],
        type: r.unit_type_id,
        plan: r.rate_plan_id,
        start: r.start_date,
        end: r.end_date,
      })
  }
  return batches
}
const span = (start: string, end: string) => (Date.parse(end) - Date.parse(start)) / 86400000 + 1
/** Reads current state, never the state when the change was queued, so a late retry still sends the truth. */
async function payload(tx: Tx, b: Batch, m: Mapping) {
  const { doors, currency } = await tx.one<{ doors: number; currency: string }>(
    `select count(u.id)::int doors,o.default_currency currency from organizations o left join units u on u.unit_type_id=$1 and u.status='active' group by o.id`,
    [b.type],
  )
  // A stay that begins earlier can run into these nights, so its longest length may have changed too.
  let start = b.start
  if (doors > 1) {
    const today = await localToday(tx, b.type)
    const earliest = shift(b.start, -Math.max(0, Math.min(90, 730 - span(b.start, b.end))))
    start = [earliest < today ? today : earliest, b.start].sort()[0]
  }
  const end = shift(b.end, 1)
  const inventory = await sellable(tx, b.type, start, end)
  const rates = await prices(tx, b.type, m.rate_plan_id, start, end, {
    markupPercentage: Number(m.markup_percentage),
    fixedFeeAddition: Number(m.fixed_fee_addition),
    currencyRounding: 'two_decimals',
    digits: currencyDigits(currency),
  })
  return inventory.map(({ day, available, longest }, i): Delta => {
    const { rate, rules } = rates[i]
    const minStay = rules?.min_stay ?? 1,
      maxStay = rules?.max_stay ?? 365
    // When no door can take even the shortest allowed stay, nobody may arrive that night.
    const short = longest !== undefined && longest < minStay
    return {
      startDate: day,
      endDate: day,
      availability: available,
      rate,
      minStay,
      maxStay: short ? maxStay : Math.min(maxStay, longest ?? maxStay),
      stopSell: rules?.stop_sell ?? false,
      closedToArrival: short || (rules?.closed_to_arrival ?? false),
      closedToDeparture: rules?.closed_to_departure ?? false,
      externalPropertyId: m.external_property_id,
      externalRoomId: m.external_room_id,
      externalRateId: m.external_rate_id,
    }
  })
}
/** Lists every destination of a batch and gives each its own delivery record, once per batch. */
async function plan(tx: Tx, b: Batch) {
  const job = b.ids[0]
  const open = await tx.rows<{ target: string | null }>(
    "select target_delivery target from ari_outbox where job_id=$1 and status='processing' order by (id::text=$1) desc for update",
    [job],
  )
  if (!open.length) return
  const mappings = await tx.rows<Mapping>(
    `select c.id,c.provider_code,c.encrypted_credentials,c.channel_code,m.rate_plan_id,m.external_property_id,m.external_room_id,m.external_rate_id,m.markup_percentage,m.fixed_fee_addition,
      m.sync_enabled and c.status='active' live
     from channel_mappings m join channel_connections c on c.id=m.channel_connection_id left join ari_deliveries d on d.id=$3
     where m.unit_type_id=$1 and ($2::uuid is null or m.rate_plan_id=$2)
     and ($3::uuid is null or (d.channel_connection_id=c.id and d.external_room_id=m.external_room_id and d.external_rate_id=m.external_rate_id))
     order by c.created_at,m.created_at,m.id`,
    [b.type, b.plan, open[0].target],
  )
  // A destination can have an old switched-off mapping beside its live one. The live one speaks for it.
  const live = mappings.filter((m) => m.live)
  const off = mappings.filter(
    (m) =>
      !live.some(
        (l) =>
          l.id === m.id &&
          l.external_room_id === m.external_room_id &&
          l.external_rate_id === m.external_rate_id,
      ),
  )
  const deliver = async (status: string, m?: Mapping) => {
    const key = [job, m?.id, m?.external_room_id, m?.external_rate_id]
    await tx.rows(
      `insert into ari_deliveries(job_id,channel_connection_id,external_room_id,external_rate_id,unit_type_id,start_date,end_date,status)
       values($1,$2,$3,$4,$5,$6,$7,$8) on conflict do nothing`,
      [...key, b.type, b.start, b.end, status],
    )
    if (status !== 'queued')
      // Only the latest skipped change matters to whoever fixes the mapping.
      await tx.rows(
        `update ari_deliveries set resolved_at=now() where status=$1 and unit_type_id=$2 and job_id<>$3 and resolved_at is null
         and channel_connection_id is not distinct from $4 and external_room_id is not distinct from $5 and external_rate_id is not distinct from $6`,
        [status, b.type, job, m?.id, m?.external_room_id, m?.external_rate_id],
      )
    return tx.one<Delivery>(
      `select id,status,attempts from ari_deliveries where job_id=$1 and channel_connection_id is not distinct from $2
       and external_room_id is not distinct from $3 and external_rate_id is not distinct from $4`,
      key,
    )
  }
  if (!mappings.length) await deliver('unmapped')
  for (const m of off) await deliver('disabled', m)
  const targets: { mapping: Mapping; delivery: Delivery }[] = []
  for (const mapping of live) targets.push({ mapping, delivery: await deliver('queued', mapping) })
  return { targets, skipped: mappings.length ? 'disabled' : 'unmapped' }
}
const permanent = (error: unknown) => error instanceof RemoteError && !error.retryable
async function push(
  org: string,
  b: Batch,
  { mapping: m, delivery: d }: { mapping: Mapping; delivery: Delivery },
  adapter: Adapter | undefined,
  { last, attempt }: { last: boolean; attempt: number },
) {
  const { calls, error } = await record(async () => {
    if (!adapter) throw Error('No adapter for ' + m.provider_code)
    const deltas = await tenant(org, (tx) => payload(tx, b, m))
    const credentials = await decrypt(m.encrypted_credentials, org + ':' + m.channel_code)
    // Each attempt may carry newer state, so it must not be mistaken for a repeat of the last one.
    await adapter.pushARI(credentials, deltas, d.id + '-' + (d.attempts + 1))
  })
  const failed = error !== undefined && (last || !adapter || permanent(error))
  await tenant(org, async (tx) => {
    await logCalls(tx, 'outbound_ari', m.id, calls, {
      attempt,
      delivery: d.id,
      detail: { job: b.ids[0], start: b.start, end: b.end, count: b.ids.length },
    })
    await tx.rows(
      `update ari_deliveries set status=$2,attempts=attempts+1,http_status=$3,last_error=$4,updated_at=now() where id=$1`,
      [
        d.id,
        error === undefined ? 'delivered' : failed ? 'failed' : 'queued',
        calls.at(-1)?.status,
        error === undefined ? null : reason(error).message.slice(0, 500),
      ],
    )
    if (failed) {
      await alert(
        tx,
        'high',
        'delivery_failed',
        m.id,
        `${m.channel_code} rejected an availability or price update. Check its connection, then retry it.`,
      )
      return
    }
    if (error !== undefined) return
    // Whatever failed earlier for these same nights and this same listing is now out of date.
    await tx.rows(
      `update ari_deliveries set resolved_at=now() where id<>$1 and resolved_at is null and unit_type_id=$2 and start_date>=$3 and end_date<=$4
       and (status='unmapped' or (status in ('failed','quarantined','disabled') and channel_connection_id=$5 and external_room_id=$6 and external_rate_id=$7))`,
      [d.id, b.type, b.start, b.end, m.id, m.external_room_id, m.external_rate_id],
    )
    await settle(tx, 'worker')
  })
  return { error, failed }
}
/** Pushes a batch to each destination that still needs it. Throws only when another attempt could help. */
export async function dispatch(
  org: string,
  b: Batch,
  providers: Record<string, Adapter | undefined>,
  run: { last: boolean; attempt: number },
) {
  const work = await tenant(org, (tx) => plan(tx, b))
  if (!work) return
  let again: unknown,
    failed = work.targets.some((t) => t.delivery.status === 'failed')
  for (const target of work.targets) {
    if (target.delivery.status !== 'queued') continue
    const result = await push(org, b, target, providers[target.mapping.provider_code], run)
    if (result.failed) failed = true
    // Wait for the slowest provider, so no one is asked again too soon.
    else if (result.error !== undefined && !(again instanceof RemoteError && again.retryAfter))
      again = result.error
  }
  if (again !== undefined) throw again
  await tenant(org, async (tx) => {
    await tx.rows(
      "update ari_outbox set status=$1,processed_at=now() where job_id=$2 and status='processing'",
      [work.targets.length ? (failed ? 'failed' : 'completed') : work.skipped, b.ids[0]],
    )
  })
}
export function distribution(org: string, providers: Record<string, Adapter | undefined> = adapters) {
  const connection = { url: redisUrl() }
  // A separate single-consumer queue per tenant prevents large backlogs blocking other tenants.
  const name = 'ari-' + org,
    queue = new Queue<Batch>(name, { connection })
  const worker = new Worker<Batch>(
    name,
    async (job) => {
      await trace.getTracer('guestfrom').startActiveSpan('ari.push', async (active) => {
        try {
          await dispatch(org, job.data, providers, {
            last: job.attemptsMade >= attempts - 1,
            attempt: job.attemptsMade,
          })
        } catch (e) {
          // The provider asked everyone to wait, so hold this tenant's other pushes as well.
          if (e instanceof RemoteError && e.status === 429 && e.retryAfter)
            await worker.rateLimit(e.retryAfter)
          throw e
        } finally {
          active.end()
        }
      })
    },
    {
      connection,
      concurrency: 1,
      limiter: { max: Number(process.env.ARI_JOBS_PER_MINUTE ?? 60), duration: 60000 },
      settings: { backoffStrategy: (made, _type, error) => backoff(made, error) },
    },
  )
  const unavailable = (e: Error) => log('error', 'queue_unavailable', { org, ...reason(e) })
  worker.on('error', unavailable)
  queue.on('error', unavailable)
  let configured = false
  async function poll() {
    if (!configured) {
      await queue.setGlobalConcurrency(1)
      configured = true
    }
    // Store the batch durably before handing it to Redis. A stable job ID makes replay safe.
    const pending = await tenant(org, async (tx) => {
      // If Redis lost the job, offer it again under the same ID. If it is only waiting, adding it changes nothing.
      await tx.rows(
        "update ari_outbox set status='queued' where status='processing' and processed_at<now()-interval '15 minutes'",
      )
      const work = await claim(tx)
      for (const b of work)
        await tx.rows("update ari_outbox set job_id=$1,status='queued' where id=ANY($2::uuid[])", [
          b.ids[0],
          b.ids,
        ])
      return tx.rows<Batch & { slow: boolean }>(
        `select array_agg(id order by (id=job_id::uuid) desc,id) ids,unit_type_id type,rate_plan_id plan,min(start_date) start,max(end_date) "end",
          bool_and(reason in ${bulk}) slow from ari_outbox where status='queued' group by job_id,unit_type_id,rate_plan_id order by min(created_at)`,
      )
    })
    for (const { slow, ...b } of pending) {
      const owns = await tenant(org, async (tx) => {
        const claimed = await tx.rows(
          "update ari_outbox set status='processing',processed_at=now() where job_id=$1 and status='queued' returning id",
          [b.ids[0]],
        )
        return claimed.length > 0
      })
      if (!owns) continue
      await queue
        .add('push', b, {
          jobId: b.ids[0],
          attempts,
          backoff: { type: 'guestfrom' },
          // Bookings overtake a year of price edits.
          ...(slow ? { priority: 10 } : {}),
          removeOnComplete: true,
          removeOnFail: true,
        })
        .catch(async (e) => {
          await tenant(org, (tx) =>
            tx.rows("update ari_outbox set status='queued' where job_id=$1 and status='processing'", [
              b.ids[0],
            ]),
          )
          throw e
        })
    }
    return pending.length
  }
  return {
    poll,
    queue,
    worker,
    close: async () => {
      await worker.close()
      await queue.close()
    },
  }
}
