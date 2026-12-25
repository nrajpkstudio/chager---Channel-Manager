import { Queue, Worker } from 'bullmq'
import { trace } from '@opentelemetry/api'
import { adapters, RemoteError, type Adapter, type Delta } from '../../packages/adapters'
import { backoff, record } from '../../packages/adapters/http'
import { currencyDigits, localToday, prices, sellable, shift } from '../../packages/ari-engine'
import { settle } from '../../packages/ari-engine/outbox'
import { alert } from '../../packages/audit'
import { cache, redisUrl } from '../../packages/cache'
import { tenant, type Tx } from '../../packages/db'
import { log, reason } from '../../packages/log'
import { decrypt, type Envelope } from '../../packages/security'
import { logCalls } from './calls'
/** Every change of one property that goes out together. Its rows say what changed. */
export type Batch = { ids: string[] }
type Row = {
  id: string
  type: string
  plan: string | null
  start: string
  end: string
  reason: string
  target: string | null
}
type Mapping = {
  id: string
  live: boolean
  type: string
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
type Target = { mapping: Mapping; delivery: Delivery; rows: Row[] }
// Nights with nothing left to sell cannot wait for more changes to arrive.
const urgent = "('capacity_conflict','overbooked','sold_out')"
const bulk =
  "('manual_sync','markup','reconciliation','rate_override','season_rule','rule_removed','launch')"
const priced = ['rate_override', 'season_rule', 'rule_removed', 'markup']
const whole = ['manual_sync', 'reconciliation', 'launch', 'delivery_retry']
const attempts = 5
/**
 * Takes what is waiting, one batch per property. Channex allows ten updates a minute for each, so after eight
 * the rest waits and merges, and the last two are kept for nights that must close now.
 */
export async function claim(tx: Tx) {
  const rows = await tx.rows<{ id: string; property: string; target: string | null }>(
    `with recent as (select t.property_id property,count(distinct d.job_id) sent from ari_deliveries d join unit_types t on t.id=d.unit_type_id
       join channel_connections c on c.id=d.channel_connection_id where c.provider_code='channex' and d.updated_at>now()-interval '1 minute'
       and d.status in ('queued','delivered','failed') group by 1)
     select a.id,t.property_id property,a.target_delivery target from ari_outbox a join unit_types t on t.id=a.unit_type_id left join recent r on r.property=t.property_id
     where a.status='pending' and (a.created_at<=now()-interval '2 seconds' or a.reason in ${urgent})
     and (a.reason in ${urgent} or not exists(select from ari_outbox b where b.status='pending' and b.unit_type_id=a.unit_type_id and b.rate_plan_id is not distinct from a.rate_plan_id and b.created_at>now()-interval '2 seconds' and b.start_date<=a.end_date+1 and b.end_date>=a.start_date-1))
     and coalesce(r.sent,0)<case when a.reason in ${urgent} then 10 else 8 end
     order by a.target_delivery nulls first,t.property_id,a.created_at,a.id limit 1000 for update of a skip locked`,
  )
  const batches = new Map<string, Batch>()
  for (const r of rows) {
    const key = r.target ?? r.property
    const batch = batches.get(key)
    if (batch) batch.ids.push(r.id)
    else batches.set(key, { ids: [r.id] })
  }
  return [...batches.values()]
}
/** Runs of neighbouring nights, none longer than one query may cover. */
function runs(nights: string[]) {
  const list: { start: string; end: string }[] = []
  for (const day of [...nights].sort()) {
    const last = list.at(-1)
    if (last && shift(last.end, 1) === day && day < shift(last.start, 730)) last.end = day
    else list.push({ start: day, end: day })
  }
  return list
}
/**
 * What a listing was last told about prices and rules, night by night. It only spares repeats: whatever is
 * missing here is sent, and the nightly comparison sends everything anyway.
 */
const memory = (m: Mapping) => ['ari:told', m.id, m.external_room_id, m.external_rate_id].join(':')
async function remember(m: Mapping, told: Map<string, string>) {
  if (told.size)
    await cache()
      .multi()
      .hset(memory(m), told)
      .expire(memory(m), 3 * 86400)
      .exec()
}
const troubles = "('failed','quarantined','unmapped','disabled')"
/** Reads current state, never the state when the change was queued, so a late retry still sends the truth. */
async function payload(
  tx: Tx,
  { mapping: m, delivery, rows }: Target,
  known: Record<string, string>,
  horizon?: number,
) {
  const { doors, currency, open } = await tx.one<{ doors: number; currency: string; open: boolean }>(
    `select count(u.id)::int doors,o.default_currency currency,
      exists(select from ari_deliveries d where d.unit_type_id=$1 and d.status in ${troubles} and d.resolved_at is null and d.id<>$2) open
     from organizations o left join units u on u.unit_type_id=$1 and u.status='active' group by o.id`,
    [m.type, delivery.id],
  )
  const today = await localToday(tx, m.type)
  const last = horizon === undefined ? undefined : shift(today, horizon - 1)
  // Prices marked 'maybe' are sent only if they differ from what the listing was last told.
  type Need = boolean | 'maybe'
  const wanted = new Map<string, { rooms: boolean; prices: Need }>()
  const want = (from: string, to: string, rooms: boolean, prices: Need) => {
    const end = last !== undefined && last < to ? last : to
    for (let day = from < today ? today : from; day <= end; day = shift(day, 1)) {
      const now = wanted.get(day)
      wanted.set(day, {
        rooms: rooms || !!now?.rooms,
        prices: prices === true || now?.prices === true || prices || !!now?.prices,
      })
    }
  }
  for (const r of rows) {
    // While something is unresolved everything is sent, so that success can close it.
    const all = open || whole.includes(r.reason)
    const price = priced.includes(r.reason)
    want(r.start, r.end, all || !price, all || price || (doors > 1 && 'maybe'))
    // A stay that begins earlier can run into these nights, so its longest length may have changed too.
    if (doors > 1 && !price) want(shift(r.start, -90), shift(r.start, -1), false, 'maybe')
  }
  const deltas: Delta[] = []
  const told = new Map<string, string>()
  for (const run of runs([...wanted.keys()])) {
    const end = shift(run.end, 1)
    const inventory = await sellable(tx, m.type, run.start, end)
    const rates = await prices(tx, m.type, m.rate_plan_id, run.start, end, {
      markupPercentage: Number(m.markup_percentage),
      fixedFeeAddition: Number(m.fixed_fee_addition),
      currencyRounding: 'two_decimals',
      digits: currencyDigits(currency),
    })
    for (const [i, { day, available, longest }] of inventory.entries()) {
      const { rate, rules } = rates[i]
      const { rooms, prices: need } = wanted.get(day)!
      const minStay = rules?.min_stay ?? 1,
        maxStay = rules?.max_stay ?? 365
      // When no door can take even the shortest allowed stay, nobody may arrive that night.
      const short = longest !== undefined && longest < minStay
      const terms = {
        rate,
        minStay,
        maxStay: short ? maxStay : Math.min(maxStay, longest ?? maxStay),
        stopSell: rules?.stop_sell ?? false,
        closedToArrival: short || (rules?.closed_to_arrival ?? false),
        closedToDeparture: rules?.closed_to_departure ?? false,
      }
      const text = JSON.stringify(Object.values(terms))
      const priceToo = need === true || (need === 'maybe' && known[day] !== text)
      if (!rooms && !priceToo) continue
      if (priceToo) told.set(day, text)
      deltas.push({
        startDate: day,
        endDate: day,
        availability: available,
        ...terms,
        externalPropertyId: m.external_property_id,
        externalRoomId: m.external_room_id,
        externalRateId: m.external_rate_id,
        ...(rooms && priceToo ? {} : { skip: rooms ? 'prices' : 'rooms' }),
      })
    }
  }
  return { deltas, told, today, last }
}
const suits = (r: Row, m: Mapping) => r.type === m.type && (r.plan === null || r.plan === m.rate_plan_id)
const from = (rows: Row[]) => rows.map((r) => r.start).sort()[0]
const until = (rows: Row[]) =>
  rows
    .map((r) => r.end)
    .sort()
    .at(-1)
/** Lists every destination of a batch and gives each its own delivery record, once per batch. */
async function plan(tx: Tx, job: string) {
  const rows = await tx.rows<Row>(
    `select id,unit_type_id type,rate_plan_id plan,start_date start,end_date "end",reason,target_delivery target
     from ari_outbox where job_id=$1 and status='processing' order by start_date,id for update`,
    [job],
  )
  if (!rows.length) return
  const mappings = await tx.rows<Mapping>(
    `select c.id,c.provider_code,c.encrypted_credentials,c.channel_code,m.unit_type_id type,m.rate_plan_id,m.external_property_id,m.external_room_id,m.external_rate_id,m.markup_percentage,m.fixed_fee_addition,
      m.sync_enabled and c.status='active' live
     from channel_mappings m join channel_connections c on c.id=m.channel_connection_id left join ari_deliveries d on d.id=$2
     where m.unit_type_id=any($1::uuid[])
     and ($2::uuid is null or (d.channel_connection_id=c.id and d.external_room_id=m.external_room_id and d.external_rate_id=m.external_rate_id))
     order by c.created_at,m.created_at,m.id`,
    [[...new Set(rows.map((r) => r.type))], rows[0].target],
  )
  const live = mappings.filter((m) => m.live)
  // A destination can have an old switched-off mapping beside its live one. The live one speaks for it.
  const off = mappings.filter(
    (m) =>
      !m.live &&
      !live.some(
        (l) =>
          l.id === m.id &&
          l.external_room_id === m.external_room_id &&
          l.external_rate_id === m.external_rate_id,
      ),
  )
  const deliver = async (status: string, type: string, mine: Row[], m?: Mapping) => {
    const key = [job, type, m?.id, m?.external_room_id, m?.external_rate_id]
    await tx.rows(
      `insert into ari_deliveries(job_id,unit_type_id,channel_connection_id,external_room_id,external_rate_id,start_date,end_date,status)
       values($1,$2,$3,$4,$5,$6,$7,$8) on conflict do nothing`,
      [...key, from(mine), until(mine), status],
    )
    if (status !== 'queued')
      // Only the latest skipped change matters to whoever fixes the mapping.
      await tx.rows(
        `update ari_deliveries set resolved_at=now() where status=$1 and unit_type_id=$2 and job_id<>$3 and resolved_at is null
         and channel_connection_id is not distinct from $4 and external_room_id is not distinct from $5 and external_rate_id is not distinct from $6`,
        [status, type, job, m?.id, m?.external_room_id, m?.external_rate_id],
      )
    return tx.one<Delivery>(
      `select id,status,attempts from ari_deliveries where job_id=$1 and unit_type_id=$2 and channel_connection_id is not distinct from $3
       and external_room_id is not distinct from $4 and external_rate_id is not distinct from $5`,
      key,
    )
  }
  const lost = rows.filter((r) => !mappings.some((m) => suits(r, m)))
  for (const type of new Set(lost.map((r) => r.type)))
    await deliver(
      'unmapped',
      type,
      lost.filter((r) => r.type === type),
    )
  const targets: Target[] = []
  for (const mapping of [...off, ...live]) {
    const mine = rows.filter((r) => suits(r, mapping))
    if (!mine.length) continue
    const delivery = await deliver(mapping.live ? 'queued' : 'disabled', mapping.type, mine, mapping)
    if (mapping.live) targets.push({ mapping, delivery, rows: mine })
  }
  return { rows, targets, lost: new Set(lost) }
}
const permanent = (error: unknown) => error instanceof RemoteError && !error.retryable
/** Sends every waiting destination of one property on one connection as a single update. */
async function push(
  org: string,
  job: string,
  group: Target[],
  adapter: Adapter | undefined,
  { last, attempt }: { last: boolean; attempt: number },
) {
  const { mapping: m, delivery: first } = group[0]
  const sent: { target: Target; told: Map<string, string>; today: string; last?: string }[] = []
  const { calls, value, error } = await record(async () => {
    if (!adapter) throw Error('No adapter for ' + m.provider_code)
    const deltas: Delta[] = []
    for (const target of group) {
      const known = await cache().hgetall(memory(target.mapping))
      const p = await tenant(org, (tx) => payload(tx, target, known, adapter.horizon))
      deltas.push(...p.deltas)
      sent.push({ target, told: p.told, today: p.today, last: p.last })
      // Until an answer arrives, nobody knows what the listing was told.
      if (p.told.size) await cache().hdel(memory(target.mapping), ...p.told.keys())
    }
    // Everything asked for is already over, or further ahead than the provider keeps.
    if (!deltas.length) return
    const credentials = await decrypt(m.encrypted_credentials, org + ':' + m.channel_code)
    // Each attempt may carry newer state, so it must not be mistaken for a repeat of the last one.
    return adapter.pushARI(credentials, deltas, first.id + '-' + (first.attempts + 1))
  })
  const gone = error !== undefined && (last || !adapter || permanent(error))
  const refused = (t: Target) =>
    value?.find((r) =>
      r.rate === undefined
        ? r.room === undefined || r.room === t.mapping.external_room_id
        : r.rate === t.mapping.external_rate_id,
    )
  await tenant(org, async (tx) => {
    const rows = group.flatMap((t) => t.rows)
    await logCalls(tx, 'outbound_ari', m.id, calls, {
      attempt,
      delivery: first.id,
      detail: { job, start: from(rows), end: until(rows), count: new Set(rows).size },
    })
    let failed = false
    for (const t of group) {
      const problem = error === undefined ? refused(t)?.reason : reason(error).message
      const status =
        problem === undefined ? 'delivered' : error === undefined || gone ? 'failed' : 'queued'
      if (status === 'failed') failed = true
      t.delivery.status = status
      await tx.rows(
        `update ari_deliveries set status=$2,attempts=attempts+1,http_status=$3,last_error=$4,updated_at=now() where id=$1`,
        [t.delivery.id, status, calls.at(-1)?.status, problem?.slice(0, 500) ?? null],
      )
    }
    for (const { target, told } of sent)
      if (target.delivery.status === 'delivered') await remember(target.mapping, told)
    // Whatever failed earlier for these same nights and this same listing is now out of date.
    for (const { target: t, today, last: edge } of sent) {
      if (t.delivery.status !== 'delivered') continue
      const covered = t.rows.flatMap((r) => {
        const nights: string[] = []
        for (let day = r.start; day <= r.end; day = shift(day, 1)) nights.push(day)
        return nights
      })
      for (const run of runs([...new Set(covered)]))
        await tx.rows(
          `update ari_deliveries set resolved_at=now() where id<>$1 and resolved_at is null and unit_type_id=$2
           and greatest(start_date,$8::date)>=$3 and least(end_date,$9::date)<=$4
           and (status='unmapped' or (status in ('failed','quarantined','disabled') and channel_connection_id=$5 and external_room_id=$6 and external_rate_id=$7))`,
          [
            t.delivery.id,
            t.mapping.type,
            run.start,
            run.end,
            m.id,
            t.mapping.external_room_id,
            t.mapping.external_rate_id,
            today,
            edge,
          ],
        )
    }
    if (failed)
      await alert(
        tx,
        'high',
        'delivery_failed',
        m.id,
        `${m.channel_code} rejected an availability or price update. Check its connection, then retry it.`,
      )
    await settle(tx, 'worker')
  })
  return gone ? undefined : error
}
/** Pushes a batch to each destination that still needs it. Throws only when another attempt could help. */
export async function dispatch(
  org: string,
  b: Batch,
  providers: Record<string, Adapter | undefined>,
  run: { last: boolean; attempt: number },
) {
  const job = b.ids[0]
  const work = await tenant(org, (tx) => plan(tx, job))
  if (!work) return
  const groups = new Map<string, Target[]>()
  for (const t of work.targets) {
    if (t.delivery.status !== 'queued') continue
    const key = t.mapping.id + ':' + t.mapping.external_property_id
    groups.set(key, [...(groups.get(key) ?? []), t])
  }
  let again: unknown
  for (const group of groups.values()) {
    const error = await push(org, job, group, providers[group[0].mapping.provider_code], run)
    // Wait for the slowest provider, so no one is asked again too soon.
    if (error !== undefined && !(again instanceof RemoteError && again.retryAfter)) again = error
  }
  if (again !== undefined) throw again
  await tenant(org, async (tx) => {
    for (const row of work.rows) {
      const mine = work.targets.filter((t) => t.rows.includes(row))
      const failed = mine.some((t) => t.delivery.status === 'failed')
      const status = work.lost.has(row)
        ? 'unmapped'
        : !mine.length
          ? 'disabled'
          : failed
            ? 'failed'
            : 'completed'
      await tx.rows(
        "update ari_outbox set status=$1,processed_at=now() where id=$2 and status='processing'",
        [status, row.id],
      )
    }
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
        `select array_agg(id order by (id=job_id::uuid) desc,id) ids,bool_and(reason in ${bulk}) slow
         from ari_outbox where status='queued' group by job_id order by min(created_at)`,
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
