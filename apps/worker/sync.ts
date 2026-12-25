import { Queue, Worker, UnrecoverableError } from 'bullmq'
import { tenant, type Tx } from '../../packages/db'
import { availability, prices, shift } from '../../packages/ari-engine'
import { adapters, type Adapter, type Delta, RemoteError } from '../../packages/adapters'
import { decrypt, type Envelope } from '../../packages/security'
import { trace } from '@opentelemetry/api'
export type Batch = { ids: string[]; type: string; plan: string | null; start: string; end: string }
type Mapping = {
  id: string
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
export async function claim(tx: Tx) {
  const rows = await tx.rows<{
    id: string
    unit_type_id: string
    rate_plan_id: string | null
    start_date: string
    end_date: string
  }>(`select * from ari_outbox a where status='pending'
 and (created_at<=now()-interval '2 seconds' or reason='capacity_conflict')
 and (reason='capacity_conflict' or not exists(select from ari_outbox b where b.status='pending' and b.unit_type_id=a.unit_type_id and b.rate_plan_id is not distinct from a.rate_plan_id and b.created_at>now()-interval '2 seconds' and b.start_date<=a.end_date+1 and b.end_date>=a.start_date-1))
 order by unit_type_id,rate_plan_id,start_date,end_date,id limit 1000 for update skip locked`)
  const batches: Batch[] = []
  for (const r of rows) {
    const last = batches.at(-1)
    if (
      last &&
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
async function payload(tx: Tx, b: Batch, m: Mapping) {
  const end = shift(b.end, 1)
  const inventory = await availability(tx, b.type, b.start, end)
  const rates = await prices(tx, b.type, m.rate_plan_id, b.start, end, {
    markupPercentage: Number(m.markup_percentage),
    fixedFeeAddition: Number(m.fixed_fee_addition),
    currencyRounding: 'two_decimals',
  })
  return inventory.map(({ day, available }, i): Delta => {
    const { rate, rules } = rates[i]
    return {
      startDate: day,
      endDate: day,
      availability: available,
      rate,
      minStay: rules?.min_stay ?? 1,
      maxStay: rules?.max_stay ?? 365,
      stopSell: rules?.stop_sell ?? false,
      closedToArrival: rules?.closed_to_arrival ?? false,
      closedToDeparture: rules?.closed_to_departure ?? false,
      externalPropertyId: m.external_property_id,
      externalRoomId: m.external_room_id,
      externalRateId: m.external_rate_id,
    }
  })
}
const delay = [2000, 8000, 32000, 120000]
export async function dispatch(
  org: string,
  b: Batch,
  providers: Record<string, Adapter>,
  last: boolean,
) {
  const mappings = await tenant(org, (tx) =>
    tx.rows<Mapping>(
      `select c.id,c.provider_code,c.encrypted_credentials,c.channel_code,m.rate_plan_id,m.external_property_id,m.external_room_id,m.external_rate_id,m.markup_percentage,m.fixed_fee_addition
 from channel_mappings m join channel_connections c on c.id=m.channel_connection_id where m.sync_enabled and c.status='active' and m.unit_type_id=$1 and ($2::uuid is null or m.rate_plan_id=$2) and exists(select from ari_outbox where job_id=$3 and status='processing')`,
      [b.type, b.plan, b.ids[0]],
    ),
  )
  let failure: unknown
  for (const m of mappings) {
    const start = Date.now()
    let status = 200
    try {
      const deltas = await tenant(org, (tx) => payload(tx, b, m))
      const creds = await decrypt(m.encrypted_credentials, org + ':' + m.channel_code)
      await providers[m.provider_code].pushARI(
        creds,
        deltas,
        b.ids[0] + '-' + m.id + '-' + m.rate_plan_id,
      )
    } catch (err) {
      status = err instanceof RemoteError ? err.status : 503
      failure =
        status >= 400 && status < 500 && status !== 429
          ? new UnrecoverableError('Review mapping credentials')
          : err
    }
    await tenant(org, (tx) =>
      tx.rows(
        `insert into sync_audit_logs(channel_connection_id,direction,http_status,latency_ms,request_payload) values($1,'outbound_ari',$2,$3,$4)`,
        [
          m.id,
          status,
          Date.now() - start,
          { job: b.ids[0], start: b.start, end: b.end, count: b.ids.length },
        ],
      ),
    )
  }
  if (!failure || last || failure instanceof UnrecoverableError)
    await tenant(org, (tx) =>
      tx.rows(
        "update ari_outbox set status=$1,processed_at=now() where job_id=$2 and status='processing'",
        [failure ? 'failed' : 'completed', b.ids[0]],
      ),
    )
  if (failure) throw failure
}
export function distribution(org: string, providers = adapters) {
  const connection = { url: process.env.REDIS_URL ?? 'redis://localhost:6379' }
  // A separate single-consumer queue per tenant prevents large backlogs blocking other tenants.
  const name = 'ari-' + org,
    queue = new Queue<Batch>(name, { connection })
  const worker = new Worker<Batch>(
    name,
    async (job) => {
      await trace.getTracer('chager').startActiveSpan('ari.push', async (span) => {
        try {
          await dispatch(org, job.data, providers, job.attemptsMade >= 4)
        } finally {
          span.end()
        }
      })
    },
    { connection, concurrency: 1, settings: { backoffStrategy: (attempts) => delay[attempts - 1] } },
  )
  worker.on('error', (e) => console.error(e.message))
  let configured = false
  async function poll() {
    if (!configured) {
      await queue.setGlobalConcurrency(1)
      configured = true
    }
    // Store the batch durably before handing it to Redis. A stable job ID makes replay safe.
    const pending = await tenant(org, async (tx) => {
      await tx.rows(
        "update ari_outbox set status='pending',job_id=null where status='processing' and processed_at<now()-interval '15 minutes'",
      )
      const work = await claim(tx)
      for (const b of work)
        await tx.rows("update ari_outbox set job_id=$1,status='queued' where id=ANY($2::uuid[])", [
          b.ids[0],
          b.ids,
        ])
      return tx.rows<Batch>(
        `select array_agg(id order by (id=job_id::uuid) desc,id) ids,unit_type_id type,rate_plan_id plan,min(start_date) start,max(end_date) "end" from ari_outbox where status='queued' group by job_id,unit_type_id,rate_plan_id order by min(created_at)`,
      )
    })
    for (const b of pending) {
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
          attempts: 5,
          backoff: { type: 'chager' },
          removeOnComplete: true,
          removeOnFail: 100,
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
