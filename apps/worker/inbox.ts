import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  adapters,
  channex as platform,
  RemoteError,
  type Adapter,
  type Channex,
  type Reservation,
} from '../../packages/adapters'
import { backoff, record } from '../../packages/adapters/http'
import {
  assign,
  availability,
  enqueue,
  horizon,
  localToday,
  overbook,
  publishAll,
  shift,
  tombstone,
  type Booking,
} from '../../packages/ari-engine'
import { settle } from '../../packages/ari-engine/outbox'
import { alert, audit, resolveAlert } from '../../packages/audit'
import { tenant, type Tx } from '../../packages/db'
import { log, reason as why } from '../../packages/log'
import { decrypt, type Envelope } from '../../packages/security'
import { logCalls } from './calls'
type Providers = Record<string, Adapter | undefined>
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
  payload: { payload: unknown; property_id?: string }
}
/** A problem a person has to fix. Its message is written here, so it is safe to show and store. */
class Rejected extends Error {}
/** A problem that can disappear by itself, such as a message overtaking its booking. */
class Early extends Error {}
const links = (tx: Tx) =>
  tx.rows<Link>(
    `select distinct c.id,c.channel_code,c.encrypted_credentials,c.provider_code,m.external_property_id from channel_connections c join channel_mappings m on c.id=m.channel_connection_id where c.status='active' order by c.channel_code,m.external_property_id`,
  )
const busy = ['55P03', '40P01', '40001', '57014', '57P01', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT']
const passing = (error: unknown) =>
  error instanceof Early ||
  (error instanceof RemoteError && error.retryable) ||
  error instanceof DOMException ||
  (error instanceof TypeError && error.cause !== undefined) ||
  busy.includes(String((error as { code?: unknown } | null)?.code))
type Stored = {
  id: string
  type: string
  plan: string | null
  unit: string | null
  start: string
  end: string
  status: string
  revision: string | null
  updated: Date | null
  room: string | null
}
/** Whether an incoming change may replace what is stored. Unknown order never undoes a cancellation. */
function supersedes(old: Stored, r: Reservation) {
  const revives = old.status === 'cancelled' && r.status !== 'cancelled'
  if (old.revision !== null && r.revision !== undefined) return r.revision > Number(old.revision)
  if (old.updated && r.updatedAt) {
    const later = Date.parse(r.updatedAt) - old.updated.getTime()
    return revives ? later > 0 : later >= 0
  }
  return old.revision === null && !old.updated && !revives
}
const holding = ['confirmed', 'hold', 'overbooked']
async function release(tx: Tx, old: Stored, r: Reservation) {
  await tx.rows(
    `update reservations set status='cancelled',ota_revision=coalesce($2,ota_revision),ota_updated_at=coalesce($3,ota_updated_at),updated_at=now() where id=$1`,
    [old.id, r.revision, r.updatedAt],
  )
  if (!holding.includes(old.status)) return
  await enqueue(tx, old.type, old.start, old.end, 'release')
  if (old.status === 'overbooked') await resolveAlert(tx, 'overbooked', old.id, 'worker')
}
const find = async (tx: Tx, channel: string, external: string) =>
  (
    await tx.rows<Stored>(
      `select id,unit_type_id type,rate_plan_id plan,assigned_unit_id unit,lower(stay_range) start,upper(stay_range) "end",status,
        ota_revision revision,ota_updated_at updated,raw_ota_payload->>'externalRoomId' room
       from reservations where channel_code=$1 and external_reservation_id=$2 for update`,
      [channel, external],
    )
  )[0]
/** Stores one room of a provider booking. Returns false when something newer is already stored. */
async function ingest(tx: Tx, r: Reservation, provider: string) {
  const old = await find(tx, r.channelCode, r.externalReservationId)
  if (old && !supersedes(old, r)) return false
  // A cancellation must work even if the listing has since been unmapped.
  if (old && r.status === 'cancelled') {
    await release(tx, old, r)
    return true
  }
  const [mapping] = await tx.rows<{ type: string; plan: string }>(
    `select m.unit_type_id type,m.rate_plan_id plan from channel_mappings m join channel_connections c on c.id=m.channel_connection_id where c.provider_code=$1 and (c.channel_code=$2 or $1='channex') and m.external_property_id=$3 and m.external_room_id=$4 and ($5::text is null or m.external_rate_id=$5) order by m.sync_enabled desc,m.created_at limit 1`,
    [provider, r.channelCode, r.externalPropertyId, r.externalRoomId, r.externalRateId],
  )
  if (!mapping) throw new Rejected('No matching room')
  // Staff may have moved this guest to another room type. A change to the dates alone does not undo that.
  const moved = old?.plan && old.room === r.externalRoomId && old.type !== mapping.type
  const place = moved ? { type: old.type, plan: old.plan ?? mapping.plan } : mapping
  const booking: Booking = {
    ...place,
    existing: old?.id,
    prefer: old?.unit ?? undefined,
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
    revision: r.revision,
    updatedAt: r.updatedAt,
    ...r.occupancy,
  }
  if (r.status === 'cancelled') {
    await tombstone(tx, booking)
    return true
  }
  if (old?.status === 'no_show' && old.start === r.checkIn && old.end === r.checkOut) {
    await tx.rows('update reservations set ota_revision=$2,ota_updated_at=$3 where id=$1', [
      old.id,
      r.revision,
      r.updatedAt,
    ])
    return true
  }
  if (old) await release(tx, old, r)
  if (!(await assign(tx, booking))) await overbook(tx, booking)
  return true
}
/** Stores every room of one provider booking together, and frees any room it no longer includes. */
async function ingestAll(tx: Tx, rooms: Reservation[], provider: string) {
  const keys = [...new Set(rooms.map((r) => r.channelCode + ':' + (r.group ?? r.externalReservationId)))]
  // Two workers can hold different events for one booking. They take turns, in a fixed order.
  for (const key of keys.sort())
    await tx.rows('select pg_advisory_xact_lock(hashtextextended($1,0))', [tx.org + ':' + key])
  let applied = 0
  const current = new Map<string, Reservation>()
  for (const r of rooms) {
    if (!(await ingest(tx, r, provider))) continue
    applied++
    if (r.group) current.set(r.channelCode + ':' + r.group, r)
  }
  for (const r of current.values()) {
    const dropped = await tx.rows<{ external: string }>(
      `select external_reservation_id external from reservations where channel_code=$1 and raw_ota_payload->>'group'=$2
       and status in ('confirmed','overbooked') and external_reservation_id<>all($3::text[])`,
      [r.channelCode, r.group, rooms.map((v) => v.externalReservationId)],
    )
    for (const { external } of dropped) {
      const old = await find(tx, r.channelCode, external)
      if (old) await release(tx, old, r)
    }
  }
  return applied
}
const guestMessage = z.object({
  thread: z.string(),
  id: z.string(),
  external: z.string(),
  channel: z.string(),
  body: z.string(),
  attachment: z.url({ protocol: /^https$/ }).optional(),
})
const channexMessage = z.object({
  id: z.string(),
  message: z.string().nullish(),
  sender: z.string(),
  booking_id: z.string().nullish(),
  message_thread_id: z.string(),
  attachments: z.array(z.unknown()).nullish(),
})
/** Channex reports every message of a thread, including our own replies, and does not name the channel. */
function translate(raw: unknown) {
  const m = channexMessage.parse(raw)
  if (m.sender !== 'guest') return null
  if (!m.booking_id) throw new Rejected('A guest wrote before booking, so answer on the channel itself')
  const files = (m.attachments ?? []).filter((a) => guestMessage.shape.attachment.safeParse(a).success)
  return {
    thread: m.message_thread_id,
    id: m.id,
    external: m.booking_id,
    channel: null,
    body: m.message || 'Sent an attachment',
    attachment: files[0] as string | undefined,
  }
}
/** Returns false for a message that needs no action. */
async function receiveMessage(tx: Tx, provider: string, raw: unknown) {
  const m = provider === 'channex' ? translate(raw) : guestMessage.parse(raw)
  if (!m) return false
  const [booking] = await tx.rows<{ id: string }>(
    `select id from reservations where external_reservation_id=$2 and (channel_code=$1 or ($1::text is null and channel_code<>'Direct'))`,
    [m.channel, m.external],
  )
  if (!booking) throw new Early('No booking for this message yet')
  await tx.rows(
    "insert into messages(reservation_id,thread_id,message_id,body,sender,status,attachment) values($1,$2,$3,$4,'guest','unread',$5) on conflict do nothing",
    [booking.id, m.thread, m.id, m.body, m.attachment],
  )
  return true
}
const facts = z.object({
  channel_name: z.string().optional(),
  channel: z.string().optional(),
  title: z.string().optional(),
})
/** Things only a person can put right, in words that say what to do. */
const notices: Record<string, { kind: string; high: boolean; say: (channel: string) => string }> = {
  booking_unmapped_room: {
    kind: 'room_unmatched',
    high: true,
    say: (c) =>
      `${c} sent a booking for a room that is not matched. Match it under Channels, then check that the stay is in the calendar.`,
  },
  booking_unmapped_rate: {
    kind: 'rate_unmatched',
    high: false,
    say: (c) => `${c} sent a booking at a rate that is not matched. Match it under Channels.`,
  },
  sync_error: {
    kind: 'channel_error',
    high: true,
    say: (c) => `${c} did not accept an update. Open it under Channels to see why.`,
  },
  rate_error: {
    kind: 'channel_error',
    high: true,
    say: (c) => `${c} did not accept a price. Open it under Channels to see why.`,
  },
  disconnect_channel: {
    kind: 'channel_disconnected',
    high: true,
    say: (c) =>
      `${c} is disconnected and no longer gets your prices or rooms. Reconnect it under Channels.`,
  },
  disconnect_listing: {
    kind: 'channel_disconnected',
    high: true,
    say: (c) => `${c} disconnected one of your listings. Check it under Channels.`,
  },
  channel_removal_warning: {
    kind: 'channel_disconnected',
    high: true,
    say: (c) =>
      `${c} will be removed soon because it is switched off. Turn it on under Channels to keep it.`,
  },
  property_removal_warning: {
    kind: 'channel_disconnected',
    high: true,
    say: () =>
      'A property without channels will be removed from the channel service soon. Connect one to keep it.',
  },
  reservation_request: {
    kind: 'channel_request',
    high: true,
    say: () => 'A guest asked to book on Airbnb. Accept or decline it there.',
  },
  alteration_request: {
    kind: 'channel_request',
    high: true,
    say: () => 'A guest asked to change a stay on Airbnb. Accept or decline it there.',
  },
  inquiry: {
    kind: 'channel_request',
    high: false,
    say: () => 'A guest sent a question on Airbnb before booking. Answer it there.',
  },
}
async function inform(tx: Tx, event: Event) {
  const notice = notices[event.event_type]
  if (!notice) return false
  const about = facts.safeParse(event.payload.payload).data
  const channel = about?.channel_name ?? about?.title ?? about?.channel ?? 'A channel'
  const subject = [event.payload.property_id ?? event.provider_code, channel].join(':')
  await alert(tx, notice.high ? 'high' : 'normal', notice.kind, subject, notice.say(channel))
  return true
}
const isBooking = (e: Event) =>
  e.provider_code === 'channex'
    ? ['booking', 'booking_new', 'booking_modification', 'booking_cancellation'].includes(e.event_type)
    : e.event_type !== 'message'
/** Asks the provider for the full booking an event refers to, using that property's own connection. */
async function fetchBookings(org: string, event: Event, provider: Adapter) {
  if (event.provider_code === 'mock')
    return { rooms: await provider.parseWebhook({}, event.payload.payload), confirm: undefined }
  const nested = z.object({ property_id: z.string() }).safeParse(event.payload.payload).data
  const property = event.payload.property_id ?? nested?.property_id
  const link = (await tenant(org, links)).find(
    (l) => l.provider_code === event.provider_code && l.external_property_id === property,
  )
  if (!link) throw new Rejected('No connection for this property')
  const { calls, value, error } = await record(async () => {
    const credentials = await decrypt(link.encrypted_credentials, org + ':' + link.channel_code)
    return provider.parseWebhook(credentials, event.payload)
  })
  await tenant(org, (tx) => logCalls(tx, 'inbound_booking', link.id, calls, { attempt: event.attempts }))
  if (value === undefined) throw error
  if (value.some((r) => r.externalPropertyId !== property))
    throw new Rejected('The booking belongs to another property')
  const confirm = async () => {
    const { calls, error } = await record(async () => {
      const credentials = await decrypt(link.encrypted_credentials, org + ':' + link.channel_code)
      await provider.acknowledge?.(credentials, event.payload)
    })
    await tenant(org, (tx) => logCalls(tx, 'booking_confirmed', link.id, calls))
    // The booking is safe here. The feed offers it again, and it is confirmed then.
    if (error !== undefined) log('warn', 'booking_not_confirmed', { org, ...why(error) })
  }
  return { rooms: value, confirm }
}
const tries = 5
/** Claims, fetches, then stores one event. No transaction is open while the provider is being asked. */
export async function processInbox(org: string, providers: Providers = adapters) {
  const event = await tenant(org, async (tx) => {
    const [next] = await tx.rows<Event>(
      `update webhook_inbox set status='processing',claimed_at=now() where id=(select id from webhook_inbox
       where (status='received' and retry_at<=now()) or (status='processing' and claimed_at<now()-interval '5 minutes')
       order by created_at limit 1 for update skip locked) returning id,attempts,provider_code,event_type,payload`,
    )
    return next
  })
  if (!event) return false
  let confirm: (() => Promise<void>) | undefined
  try {
    const provider = providers[event.provider_code]
    if (!provider) throw new Rejected('Unknown provider')
    const fetched = isBooking(event) ? await fetchBookings(org, event, provider) : null
    await tenant(org, async (tx) => {
      let note: string | null = null
      if (fetched) {
        const applied = await ingestAll(tx, fetched.rooms, event.provider_code)
        if (fetched.rooms.length && !applied) note = 'stale_revision'
      } else {
        const used =
          event.event_type === 'message'
            ? await receiveMessage(tx, event.provider_code, event.payload.payload)
            : await inform(tx, event)
        if (!used) note = 'not_needed'
      }
      await tx.rows(
        "update webhook_inbox set status='processed',processed_at=now(),error_message=$2 where id=$1",
        [event.id, note],
      )
      await settle(tx, 'worker')
    })
    confirm = fetched?.confirm
  } catch (error) {
    await tenant(org, async (tx) => {
      if (passing(error) && event.attempts < tries - 1) {
        await tx.rows(
          "update webhook_inbox set status='received',attempts=attempts+1,retry_at=now()+$2::int*interval '1 millisecond' where id=$1",
          [event.id, backoff(event.attempts + 1, error)],
        )
        return
      }
      const reason =
        error instanceof Rejected || error instanceof Early || error instanceof RemoteError
          ? error.message
          : 'Review mapping or event'
      await tx.rows(
        "update webhook_inbox set status='failed',attempts=attempts+1,error_message=$2 where id=$1",
        [event.id, reason],
      )
      await audit(tx, {
        actor: 'worker',
        action: 'ingress_failed',
        target: event.id,
        detail: { reason },
      })
      await alert(
        tx,
        'high',
        'webhook_failed',
        event.provider_code,
        `A booking or message from ${event.provider_code} could not be saved: ${reason}. Fix the cause, then retry it.`,
      )
    })
  }
  // The booking is stored by now, so nothing that goes wrong here may send it round again.
  await confirm?.().catch((e: unknown) => log('warn', 'booking_not_confirmed', { org, ...why(e) }))
  return true
}
/**
 * Collects bookings whose notice never arrived, for every workspace served here, and confirms again any that are
 * stored but still open at Channex.
 */
export async function collect(orgs: string[], channex: Channex = platform, grace = 60) {
  const open = await channex.feed()
  if (!open.length) return 0
  let found = 0
  for (const org of orgs) {
    const again = await tenant(org, async (tx) => {
      const mine = await tx.rows<{ remote: string }>(
        "select remote_id remote from channex_links where kind='property' and remote_id=any($1)",
        [[...new Set(open.map((r) => r.property))]],
      )
      const stored: string[] = []
      for (const r of open.filter((o) => mine.some((p) => p.remote === o.property))) {
        const event = {
          event: 'booking',
          property_id: r.property,
          payload: { revision_id: r.id, booking_id: r.booking, property_id: r.property },
        }
        // One that used up its tries ran into an outage, which is over now that the feed answers. Any other failure
        // needs a person first.
        const added = await tx.rows(
          `insert into webhook_inbox(provider_code,event_type,external_event_id,headers,payload) values('channex','booking',$1,'{}',$2)
           on conflict(organization_id,provider_code,external_event_id) do update set status='received',attempts=0,retry_at=now()
           where webhook_inbox.status='failed' and webhook_inbox.attempts>=$3 returning id`,
          ['revision:' + r.id, event, tries],
        )
        if (added.length) found++
        else {
          const [old] = await tx.rows(
            `select id from webhook_inbox where provider_code='channex' and external_event_id=$1 and status='processed' and processed_at<now()-$2::int*interval '1 second'`,
            // Long enough for the confirmation that follows saving to have arrived by itself.
            ['revision:' + r.id, grace],
          )
          if (old) stored.push(r.id)
        }
      }
      return stored
    })
    for (const revision_id of again)
      await channex
        .acknowledge({}, { payload: { revision_id } })
        .catch((e: unknown) => log('warn', 'booking_not_confirmed', { org, ...why(e) }))
  }
  return found
}
const window = horizon - 1
const shown = (r: { status: string; start: string; end: string }) => ({
  status: r.status === 'cancelled' ? 'cancelled' : 'confirmed',
  start: r.start,
  end: r.end,
})
type Drift = { kind: string; subject: string; day?: string; local?: object; remote?: object }
/** Reservations as the channel lists them, against ours. Anything missing or different here is stored. */
async function compareStays(org: string, c: Link, remote: Reservation[], from: Date, until: Date) {
  const drift: Drift[] = []
  let unresolved = 0
  const bookings = new Map<string, Reservation[]>()
  for (const r of remote) {
    const key = r.group ?? r.externalReservationId
    bookings.set(key, [...(bookings.get(key) ?? []), r])
  }
  for (const rooms of bookings.values()) {
    const found: Drift[] = []
    const compare = async (tx: Tx) => {
      const different: Drift[] = []
      for (const r of rooms) {
        const old = await find(tx, r.channelCode, r.externalReservationId)
        const theirs = shown({ status: r.status, start: r.checkIn, end: r.checkOut })
        const ours = old && shown(old)
        if (!ours && theirs.status !== 'cancelled')
          different.push({
            kind: 'reservation_missing_local',
            subject: r.externalReservationId,
            remote: theirs,
          })
        // Two cancelled copies agree, whatever dates they last had.
        else if (
          ours &&
          !(ours.status === 'cancelled' && theirs.status === 'cancelled') &&
          (ours.status !== theirs.status || ours.start !== theirs.start || ours.end !== theirs.end)
        )
          different.push({
            kind: 'reservation_mismatch',
            subject: r.externalReservationId,
            local: ours,
            remote: theirs,
          })
      }
      return different
    }
    const repaired = await tenant(org, async (tx) => {
      found.push(...(await compare(tx)))
      if (!found.length) return true
      await ingestAll(tx, rooms, c.provider_code)
      return !(await compare(tx)).length
    }).catch((e: unknown) => {
      if (e instanceof Rejected) return false
      throw e
    })
    drift.push(...found)
    if (!repaired) unresolved++
  }
  // An empty simulator has no opinion. A real channel that lists nothing does.
  if (c.provider_code === 'mock' && !remote.length) return { drift, unresolved }
  const missing = await tenant(org, (tx) =>
    tx.rows<{ external: string; status: string; start: string; end: string }>(
      `select r.external_reservation_id external,r.status,lower(r.stay_range) start,upper(r.stay_range) "end"
       from reservations r where r.channel_code=$1 and r.status in ('confirmed','overbooked') and upper(r.stay_range)>current_date
       and r.external_reservation_id is not null and r.raw_ota_payload->>'externalPropertyId'=$2 and r.external_reservation_id<>all($3::text[])
       and r.created_at>$4 and r.created_at<$5 and coalesce(r.ota_updated_at,r.created_at)>$4`,
      [c.channel_code, c.external_property_id, remote.map((r) => r.externalReservationId), from, until],
    ),
  )
  for (const m of missing)
    drift.push({ kind: 'reservation_missing_remote', subject: m.external, local: shown(m) })
  return { drift, unresolved: unresolved + missing.length }
}
/** Nightly counts as the channel sells them, against ours, leaving out nights with an update still on its way. */
async function compareInventory(
  org: string,
  c: Link,
  remote: { room: string; day: string; available: number }[],
) {
  const rooms = await tenant(org, (tx) =>
    tx.rows<{ room: string; type: string }>(
      `select distinct external_room_id room,unit_type_id type from channel_mappings where channel_connection_id=$1 and external_property_id=$2 and sync_enabled`,
      [c.id, c.external_property_id],
    ),
  )
  const drift: Drift[] = []
  for (const { room, type } of rooms)
    await tenant(org, async (tx) => {
      const today = await localToday(tx, type)
      const nights = await availability(tx, type, today, shift(today, window))
      const pending = await tx.rows<{ start: string; end: string }>(
        `select start_date start,end_date "end" from ari_outbox where unit_type_id=$1 and status in ('pending','queued','processing')`,
        [type],
      )
      const ours = new Map(nights.map((n) => [n.day, n.available]))
      for (const theirs of remote.filter((r) => r.room === room)) {
        const local = ours.get(theirs.day)
        if (local === undefined || local === theirs.available) continue
        if (pending.some((p) => p.start <= theirs.day && theirs.day <= p.end)) continue
        drift.push({
          kind: 'availability',
          subject: room,
          day: theirs.day,
          local: { available: local },
          remote: { available: theirs.available },
        })
      }
    })
  return drift
}
/** Compares each channel with local records, stores every difference, repairs what is safe and republishes. */
export async function reconcile(org: string, providers: Providers = adapters) {
  const run = randomUUID()
  const connections = await tenant(org, links)
  const unsettled = new Map<string, number>()
  for (const c of connections) {
    const until = await tenant(org, (tx) => tx.one<{ now: Date }>('select now()'))
    const from = new Date(until.now.getTime() - window * 86400000)
    const pulled = await record(async () => {
      const provider = providers[c.provider_code]
      if (!provider) throw new Rejected('Unknown provider')
      const credentials = await decrypt(c.encrypted_credentials, org + ':' + c.channel_code)
      const today = until.now.toISOString().slice(0, 10)
      return {
        bookings: await provider.pullReservations(
          credentials,
          c.external_property_id,
          from.toISOString(),
        ),
        inventory: await provider.pullAvailability(
          credentials,
          c.external_property_id,
          shift(today, -1),
          shift(today, window),
        ),
      }
    })
    await tenant(org, (tx) => logCalls(tx, 'reconcile', c.id, pulled.calls))
    let drift: Drift[] = [],
      open = 0
    if (pulled.value) {
      const mine = pulled.value.bookings?.filter((b) => b.channelCode === c.channel_code)
      const stays = mine
        ? await compareStays(org, c, mine, from, until.now)
        : { drift: [], unresolved: 0 }
      // Compared after repairs, so a booking that was just added is not also reported as an inventory error.
      drift = [...stays.drift, ...(await compareInventory(org, c, pulled.value.inventory ?? []))]
      open = stays.unresolved
    } else {
      const status = pulled.error instanceof RemoteError ? pulled.error.status : null
      drift = [{ kind: 'pull_failed', subject: c.external_property_id, remote: { status } }]
      open = 1
    }
    unsettled.set(c.id, (unsettled.get(c.id) ?? 0) + open)
    if (drift.length)
      await tenant(org, (tx) =>
        tx.rows(
          `insert into drift_reports(run_id,channel_connection_id,kind,subject,day,local,remote)
           select $1,$2,d.kind,d.subject,d.day,d.local,d.remote from jsonb_to_recordset($3::jsonb) as d(kind text,subject text,day date,local jsonb,remote jsonb)`,
          [run, c.id, JSON.stringify(drift)],
        ),
      )
  }
  await tenant(org, async (tx) => {
    for (const [id, count] of unsettled)
      if (count)
        await alert(
          tx,
          'normal',
          'reservation_drift',
          id,
          'A channel and this calendar disagree about a stay. Check it with the channel before changing anything.',
        )
      else await resolveAlert(tx, 'reservation_drift', id, 'worker')
    await publishAll(tx, 'reconciliation')
  })
  return run
}
const unsent = (error: unknown) => {
  const code = (error as { cause?: { code?: string } } | null)?.cause?.code
  return ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'].includes(code ?? '')
}
/** Sends one due message. If its outcome is unknown it is reported, because sending twice is worse than asking. */
export async function sendMessages(org: string, providers: Providers = adapters) {
  type Outgoing = Link & {
    message: string
    booking: string
    thread_id: string
    body: string
    attachment: string | null
    attempts: number
  }
  const fail = async (tx: Tx, message: string, booking: string) => {
    await tx.rows("update messages set status='failed' where id=$1", [message])
    await alert(
      tx,
      'high',
      'message_failed',
      booking,
      'A message to a guest may not have arrived. Check the conversation before sending it again.',
    )
  }
  const m = await tenant(org, async (tx) => {
    const lost = await tx.rows<{ id: string; booking: string }>(
      "select id,reservation_id booking from messages where status='sending' and claimed_at<now()-interval '5 minutes' for update skip locked",
    )
    for (const l of lost) await fail(tx, l.id, l.booking)
    const [next] = await tx.rows<Outgoing>(
      `select c.*,m.id message,m.reservation_id booking,m.thread_id,m.body,m.attachment,m.attempts from messages m join reservations r on r.id=m.reservation_id
       cross join lateral (select * from channel_connections c where c.status='active' and (c.channel_code=r.channel_code or (c.provider_code='channex' and r.channel_code<>'Direct'))
         order by (c.channel_code=r.channel_code) desc limit 1) c
       where m.status='queued' and m.scheduled_at<=now() order by m.scheduled_at limit 1 for update of m skip locked`,
    )
    if (next)
      await tx.rows("update messages set status='sending',claimed_at=now() where id=$1", [next.message])
    return next
  })
  if (!m) return false
  const { calls, error } = await record(async () => {
    const provider = providers[m.provider_code]
    if (!provider) throw new Rejected('Unknown provider')
    const credentials = await decrypt(m.encrypted_credentials, org + ':' + m.channel_code)
    await provider.send(credentials, m.thread_id, m.body, m.attachment ?? undefined)
  })
  await tenant(org, async (tx) => {
    await logCalls(tx, 'outbound_message', m.id, calls, { attempt: m.attempts })
    if (error === undefined) {
      await tx.rows("update messages set status='sent',attempts=attempts+1 where id=$1", [m.message])
      return
    }
    // Before any request went out, or when the provider refused it, trying again cannot duplicate it.
    const safe = !calls.length || unsent(error) || (error instanceof RemoteError && error.retryable)
    if (safe && !(error instanceof Rejected) && m.attempts < 4)
      await tx.rows(
        "update messages set attempts=attempts+1,status='queued',scheduled_at=now()+$2::int*interval '1 millisecond' where id=$1",
        [m.message, backoff(m.attempts + 1, error)],
      )
    else await fail(tx, m.message, m.booking)
  })
  return true
}
