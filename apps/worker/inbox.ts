import { z } from 'zod'
import { tenant, type Tx } from '../../packages/db'
import { adapters, RemoteError, type Reservation } from '../../packages/adapters'
import { assign, enqueue } from '../../packages/ari-engine'
import { decrypt, type Envelope } from '../../packages/security'
type Link = {
  id: string
  channel_code: string
  provider_code: string
  encrypted_credentials: Envelope
  external_property_id: string
}
type Event = {
  attempts: number
  id: string
  provider_code: string
  event_type: string
  payload: { payload: unknown }
}
async function links(tx: Tx) {
  return tx.rows<Link>(
    `select distinct c.id,c.channel_code,c.encrypted_credentials,c.provider_code,m.external_property_id from channel_connections c join channel_mappings m on c.id=m.channel_connection_id where c.status='active'`,
  )
}
class Conflict extends Error {
  constructor(
    readonly type: string,
    readonly stay: Reservation,
  ) {
    super('Capacity conflict')
  }
}
async function ingest(tx: Tx, r: Reservation, provider: string) {
  const [mapping] = await tx.rows<{ unit_type_id: string; rate_plan_id: string }>(
    `select m.unit_type_id,m.rate_plan_id from channel_mappings m join channel_connections c on c.id=m.channel_connection_id where c.provider_code=$1 and c.channel_code=$2 and m.external_property_id=$3 and m.external_room_id=$4 and ($5::text is null or m.external_rate_id=$5) limit 1`,
    [provider, r.channelCode, r.externalPropertyId, r.externalRoomId, r.externalRateId],
  )
  if (!mapping) throw Error('No matching room')
  const [old] = await tx.rows<{ id: string; start: string; end: string; unit_type_id: string }>(
    `select id,lower(stay_range) start,upper(stay_range) "end",unit_type_id from reservations where channel_code=$1 and external_reservation_id=$2 for update`,
    [r.channelCode, r.externalReservationId],
  )
  if (old) {
    await tx.rows("update reservations set status='cancelled',updated_at=now() where id=$1", [old.id])
    await enqueue(tx, old.unit_type_id, old.start, old.end, 'release')
  }
  if (r.status === 'cancelled') return

  const result = await assign(tx, {
    existing: old?.id,
    type: mapping.unit_type_id,
    plan: mapping.rate_plan_id,
    start: r.checkIn,
    end: r.checkOut,
    guest: [r.guest.firstName, r.guest.lastName].join(' ').trim(),
    external: r.externalReservationId,
    email: r.guest.email,
    phone: r.guest.phone,
    channel: r.channelCode,
    amount: r.totalAmount,
    currency: r.currency,
    status: 'confirmed',
    raw: r,
    ...r.occupancy,
  })
  if (!result) throw new Conflict(mapping.unit_type_id, r)
}
export async function processInbox(org: string) {
  return tenant(org, async (tx) => {
    const [event] = await tx.rows<Event>(
      "select * from webhook_inbox where status='received' and retry_at<=now() order by created_at limit 1 for update skip locked",
    )
    if (!event) return false
    await tx.rows('savepoint process_event')
    try {
      const data = event.payload.payload
      if (event.event_type === 'message') {
        const m = z
          .object({
            thread: z.string(),
            id: z.string(),
            external: z.string(),
            channel: z.string(),
            body: z.string(),
            attachment: z.url({ protocol: /^https$/ }).optional(),
          })
          .parse(data)
        const booking = await tx.one<{ id: string }>(
          'select id from reservations where channel_code=$1 and external_reservation_id=$2',
          [m.channel, m.external],
        )
        await tx.rows(
          "insert into messages(reservation_id,thread_id,message_id,body,sender,status,attachment) values($1,$2,$3,$4,'guest','unread',$5) on conflict do nothing",
          [booking.id, m.thread, m.id, m.body, m.attachment],
        )
      } else {
        const link = (await links(tx)).find(
          (l) =>
            l.provider_code === event.provider_code &&
            l.external_property_id === (data as { property_id: string }).property_id,
        )
        const credentials = link
          ? await decrypt(link.encrypted_credentials, org + ':' + link.channel_code)
          : {}
        const bookings = await adapters[event.provider_code].parseWebhook(
          credentials,
          event.provider_code === 'mock' ? data : event.payload,
        )
        for (const r of bookings) await ingest(tx, r, event.provider_code)
      }
      await tx.rows("update webhook_inbox set status='processed',processed_at=now() where id=$1", [
        event.id,
      ])
    } catch (err) {
      await tx.rows('rollback to savepoint process_event')
      if (err instanceof Conflict)
        await enqueue(tx, err.type, err.stay.checkIn, err.stay.checkOut, 'capacity_conflict')
      if (
        event.attempts < 4 &&
        ((err instanceof RemoteError && (err.status === 429 || err.status >= 500)) ||
          err instanceof TypeError ||
          err instanceof DOMException)
      ) {
        await tx.rows(
          "update webhook_inbox set attempts=attempts+1,retry_at=now()+$2::int * interval '1 second' where id=$1",
          [event.id, [2, 8, 32, 120][event.attempts]],
        )
        return true
      }
      const reason = err instanceof Conflict ? err.message : 'Review mapping or event'
      await tx.rows("update webhook_inbox set status='failed',error_message=$2 where id=$1", [
        event.id,
        reason,
      ])
      await tx.rows(
        "insert into audit_events(actor,action,detail) values('worker','ingress_failed',$1)",
        [{ id: event.id, reason }],
      )
    }
    return true
  })
}
export async function reconcile(org: string) {
  const connections = await tenant(org, links)
  for (const c of connections) {
    const credentials = await decrypt(c.encrypted_credentials, org + ':' + c.channel_code)
    const bookings = await adapters[c.provider_code].pullReservations(
      credentials,
      c.external_property_id,
      new Date(Date.now() - 365 * 86400000).toISOString(),
    )
    for (const b of bookings)
      await tenant(org, async (tx) => {
        const [record] = await tx.rows(
          "select id from reservations where channel_code=$1 and external_reservation_id=$2 and raw_ota_payload=$3 and status<>'cancelled'",
          [b.channelCode, b.externalReservationId, b],
        )
        if (!record) await ingest(tx, b, c.provider_code)
      })
  }
  await tenant(org, (tx) =>
    tx.rows(
      "insert into ari_outbox(unit_type_id,start_date,end_date,reason) select id,current_date,current_date+364,'reconciliation' from unit_types",
    ),
  )
}
export async function sendMessages(org: string) {
  await tenant(org, async (tx) => {
    const [m] = await tx.rows<
      Link & { message: string; thread_id: string; body: string; attachment: string }
    >(
      `select c.*,m.id message,m.thread_id,m.body,m.attachment from messages m join reservations r on r.id=m.reservation_id join channel_connections c on c.channel_code=r.channel_code where m.status='queued' and scheduled_at<=now() order by scheduled_at limit 1 for update of m skip locked`,
    )
    if (!m) return
    const creds = await decrypt(m.encrypted_credentials, org + ':' + m.channel_code)
    try {
      await adapters[m.provider_code].send(creds, m.thread_id, m.body, m.attachment)
    } catch {
      await tx.rows(
        "update messages set attempts=attempts+1,status=case when attempts>=4 then 'failed' else 'queued' end,scheduled_at=now()+least(120,2*power(4,attempts))*interval '1 second' where id=$1",
        [m.message],
      )
      return
    }
    await tx.rows("update messages set status='sent' where id=$1", [m.message])
  })
}
