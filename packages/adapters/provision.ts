import { createHash, randomUUID } from 'node:crypto'
import { publishAll } from '../ari-engine'
import { alert, resolveAlert } from '../audit'
import { cache } from '../cache'
import { tenant, type Tx } from '../db'
import { log, reason } from '../log'
import { encrypt, hookToken } from '../security'
import { channex as platform, RemoteError, type Channex } from './index'
import { record, type Call } from './http'
type Kind = 'property' | 'room' | 'rate' | 'webhook'
interface Listing {
  id: string
  name: string
  kind: string
  currency: string
  timezone: string
  country: string
  city: string
  address: string
  region: string | null
  postal_code: string | null
  email: string | null
  phone: string | null
}
interface Room {
  id: string
  name: string
  max: number
  base: number
  units: number
}
interface Plan {
  id: string
  type: string
  name: string
  price: string
}
const events = [
  'booking',
  'message',
  'booking_unmapped_room',
  'booking_unmapped_rate',
  'sync_error',
  'rate_error',
  'disconnect_channel',
  'disconnect_listing',
  'channel_removal_warning',
  'property_removal_warning',
  'reservation_request',
  'alteration_request',
  'inquiry',
].join(';')
async function read(tx: Tx, property: string) {
  const listing = await tx.one<Listing>(
    `select p.id,p.name,p.kind,o.default_currency currency,coalesce(p.timezone,o.timezone) timezone,upper(p.country_code) country,p.city,p.address,
      p.region,p.postal_code,p.email,p.phone from properties p cross join organizations o where p.id=$1`,
    [property],
  )
  const rooms = await tx.rows<Room>(
    `select t.id,t.name,t.max_occupancy max,least(coalesce(t.base_occupancy,t.max_occupancy),t.max_occupancy) base,count(u.id)::int units
     from unit_types t left join units u on u.unit_type_id=t.id and u.status='active' where t.property_id=$1 group by t.id order by t.created_at,t.id`,
    [property],
  )
  const plans = await tx.rows<Plan>(
    `select r.id,r.unit_type_id type,r.name,r.base_price price from rate_plans r join unit_types t on t.id=r.unit_type_id
     where t.property_id=$1 order by t.created_at,t.id,r.is_default desc,r.created_at,r.id`,
    [property],
  )
  const links = await tx.rows<{ kind: Kind; local: string; remote: string; sent: string }>(
    `select kind,local_id local,remote_id remote,sent from channex_links where local_id=any($1::uuid[])`,
    [[property, ...rooms.map((r) => r.id), ...plans.map((p) => p.id)]],
  )
  return { listing, rooms, plans, links }
}
/** One connection stands for every channel, because Channex speaks to all of them for us. */
const connection = async (org: string) => {
  const name = 'Channex'
  // The business key lives in the server's settings, so there is no customer secret to store.
  const sealed = await encrypt({}, org + ':' + name)
  return tenant(org, async (tx) => {
    await tx.rows(
      `insert into channel_connections(provider_code,channel_code,encrypted_credentials,kms_key_id) values('channex',$1,$2,$3)
       on conflict(organization_id,channel_code) do nothing`,
      [name, sealed, sealed.keyId],
    )
    return (
      await tx.one<{ id: string }>('select id from channel_connections where channel_code=$1', [name])
    ).id
  })
}
/** Forgets a property that no longer exists at Channex, so that connecting it starts afresh. */
const forget = (org: string, property: string) =>
  tenant(org, async (tx) => {
    const own = `(select id from unit_types where property_id=$1)`
    await tx.rows(
      `delete from channel_mappings m using channel_connections c where c.id=m.channel_connection_id and c.provider_code='channex' and m.unit_type_id in ${own}`,
      [property],
    )
    await tx.rows(
      `delete from channex_links where local_id=$1 or local_id in ${own} or local_id in (select id from rate_plans where unit_type_id in ${own})`,
      [property],
    )
  })
const linked = (org: string, property: string) =>
  tenant(org, async (tx) => {
    const [row] = await tx.rows<{ remote: string }>(
      "select remote_id remote from channex_links where kind='property' and local_id=$1",
      [property],
    )
    return row?.remote
  })
/** Drops the property if Channex has removed it, and says whether it had. */
async function removed(org: string, property: string, channex: Channex) {
  const remote = await linked(org, property)
  if (!remote || (await channex.exists(remote))) return false
  await forget(org, property)
  return true
}
/**
 * Makes Channex match this property: creates what is missing, renames what changed and skips the rest.
 * Each new record is remembered at once, so a run that breaks off continues instead of starting again.
 * With `check`, it first makes sure that Channex still has the property.
 */
export async function provision(
  org: string,
  property: string,
  channex: Channex = platform,
  check = false,
) {
  if (check) await removed(org, property, channex)
  const { listing, rooms, plans, links } = await tenant(org, (tx) => read(tx, property))
  const known = new Map(links.map((l) => [l.kind + l.local, l]))
  /** A create whose answer got lost is refused the second time, because the name is taken. Then it is ours already. */
  async function create(kind: Kind, path: string, name: string, body: Record<string, unknown>) {
    try {
      return await channex.create(path, { [name]: body })
    } catch (e) {
      if (kind === 'property' || !(e instanceof RemoteError && e.status === 422)) throw e
      const same = kind === 'webhook' ? 'callback_url' : 'title'
      const found = await channex.lookup(
        path,
        String(body.property_id),
        { [same]: body[same] },
        kind === 'rate' ? String(body.room_type_id) : undefined,
      )
      if (!found) throw e
      return found
    }
  }
  /** Returns the ID at Channex. Some fields are fixed once created, so later updates send only the others. */
  async function put(
    kind: Kind,
    local: string,
    path: string,
    name: string,
    body: Record<string, unknown>,
    later: object = body,
  ) {
    const sent = createHash('sha256').update(JSON.stringify(later)).digest('base64url')
    const link = known.get(kind + local)
    if (link?.sent === sent) return link.remote
    if (link) await channex.update(path, link.remote, { [name]: later })
    const remote = link?.remote ?? (await create(kind, path, name, body))
    await tenant(org, (tx) =>
      tx.rows(
        `insert into channex_links(kind,local_id,remote_id,sent) values($1,$2,$3,$4)
         on conflict(organization_id,kind,local_id) do update set sent=excluded.sent`,
        [kind, local, remote, sent],
      ),
    )
    return remote
  }
  const { calls, value, error } = await record(async () => {
    const hotel = await put('property', property, '/properties', 'property', {
      title: listing.name,
      currency: listing.currency,
      timezone: listing.timezone,
      property_type: listing.kind,
      country: listing.country,
      state: listing.region,
      city: listing.city,
      address: listing.address,
      zip_code: listing.postal_code,
      email: listing.email,
      phone: listing.phone,
      settings: {
        min_stay_type: 'arrival',
        // Guestfrom counts the rooms again itself after a change or cancellation.
        allow_availability_autoupdate_on_modification: false,
        allow_availability_autoupdate_on_cancellation: false,
        state_length: channex.horizon,
      },
    })
    const beds = new Map<string, string>()
    for (const r of rooms)
      beds.set(
        r.id,
        await put('room', r.id, '/room_types', 'room_type', {
          property_id: hotel,
          title: r.name,
          count_of_rooms: Math.max(1, r.units),
          occ_adults: r.max,
          occ_children: 0,
          occ_infants: 0,
          default_occupancy: r.base,
        }),
      )
    const mapped: { type: string; plan: string; room: string; rate: string }[] = []
    for (const p of plans) {
      const room = beds.get(p.type)!
      const max = rooms.find((r) => r.id === p.type)!.max
      const rate = await put(
        'rate',
        p.id,
        '/rate_plans',
        'rate_plan',
        {
          property_id: hotel,
          room_type_id: room,
          title: p.name,
          currency: listing.currency,
          sell_mode: 'per_room',
          rate_mode: 'manual',
          options: [{ occupancy: max, is_primary: true, rate: Number(p.price).toFixed(2) }],
        },
        { title: p.name },
      )
      mapped.push({ type: p.type, plan: p.id, room, rate })
    }
    const origin = process.env.APP_ORIGIN
    // Without a public address nothing can be delivered. Bookings are then collected from the feed.
    if (origin?.startsWith('https://'))
      await put('webhook', property, '/webhooks', 'webhook', {
        property_id: hotel,
        callback_url: `${origin}/api/hooks/${org}/channex?property=${property}`,
        event_mask: events,
        headers: { 'x-channex-token': hookToken(org, 'channex') },
        is_active: true,
        is_global: false,
        send_data: true,
      })
    return { hotel, mapped }
  })
  const done = value && (await link(org, property, value.hotel, value.mapped, plans))
  if (calls.length) await keep(org, calls)
  if (!value) throw error
  return { hotel: value.hotel, fresh: Boolean(done) }
}
/** Points local rates at their Channex counterparts, and publishes the ones that are new. */
async function link(
  org: string,
  property: string,
  hotel: string,
  mapped: { type: string; plan: string; room: string; rate: string }[],
  plans: Plan[],
) {
  const id = await connection(org)
  return tenant(org, async (tx) => {
    const added: string[] = []
    for (const m of mapped) {
      const [created] = await tx.rows(
        `insert into channel_mappings(channel_connection_id,unit_type_id,rate_plan_id,external_property_id,external_room_id,external_rate_id)
         values($1,$2,$3,$4,$5,$6) on conflict(channel_connection_id,unit_type_id,rate_plan_id) do nothing returning id`,
        [id, m.type, m.plan, hotel, m.room, m.rate],
      )
      if (created) added.push(m.plan)
    }
    if (!added.length) return false
    // A whole new property is one update. One new rate does not disturb the others.
    if (added.length === plans.length) await publishAll(tx, 'launch', { property })
    else for (const plan of added) await publishAll(tx, 'launch', { plan })
    return true
  })
}
const keep = async (org: string, calls: Call[]) => {
  const id = await connection(org)
  await tenant(org, async (tx) => {
    for (const c of calls)
      await tx.rows(
        `insert into sync_audit_logs(channel_connection_id,direction,http_status,latency_ms,correlation_id,method,path) values($1,'outbound_setup',$2,$3,$4,$5,$6)`,
        [id, c.status, Math.round(c.ms), c.correlation, c.method, c.path],
      )
  })
}
const ifMine = (then: string) => `if redis.call('get',KEYS[1])==ARGV[1] then return ${then} end return 0`
/** Only one setup of a property may run at a time, or both would create it. Null when another one is running. */
export async function exclusive<T>(property: string, run: () => Promise<T>) {
  const key = 'channex:setup:' + property,
    mine = randomUUID(),
    seconds = 60
  if ((await cache().set(key, mine, 'EX', seconds, 'NX')) !== 'OK') return null
  // A large property takes longer than any fixed time, so the lock is kept alive while it runs.
  const renew = setInterval(() => {
    cache()
      .eval(ifMine("redis.call('expire',KEYS[1],ARGV[2])"), 1, key, mine, seconds)
      .catch((e: unknown) => log('warn', 'setup_lock_not_renewed', reason(e)))
  }, 15000)
  try {
    return { value: await run() }
  } finally {
    clearInterval(renew)
    await cache().eval(ifMine("redis.call('del',KEYS[1])"), 1, key, mine)
  }
}
/** Carries later changes to rooms and rates over to the properties that are already connected. */
export async function refresh(org: string, channex: Channex = platform) {
  const connected = await tenant(org, (tx) =>
    tx.rows<{ id: string }>("select local_id id from channex_links where kind='property'"),
  )
  const warn = (property: string, message: string) =>
    tenant(org, (tx) => alert(tx, 'high', 'setup_failed', property, message))
  for (const { id } of connected) {
    if (await cache().exists('channex:paused:' + id)) continue
    try {
      const done = await exclusive(id, () => provision(org, id, channex))
      if (done) await tenant(org, (tx) => resolveAlert(tx, 'setup_failed', id, 'worker'))
    } catch (e) {
      log('error', 'channex_refresh_failed', { org, ...reason(e) })
      await cache().set('channex:paused:' + id, '1', 'EX', 900)
      if (!(e instanceof RemoteError) || e.retryable) continue
      const lost = e.status === 404 && (await removed(org, id, channex).catch(() => false))
      await warn(
        id,
        lost
          ? 'A property is no longer connected to its channels. Connect it again under Channels.'
          : 'A change to a room or rate could not be sent to your channels. Check its name and size.',
      )
    }
  }
}
