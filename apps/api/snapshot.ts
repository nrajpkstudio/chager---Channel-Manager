import type { Tx } from '../../packages/db'
import { production } from '../../packages/config'
/** Rooms a housekeeper may see: their own, plus unassigned rooms that need turning over today. */
export const rooms = (tx: Tx, user: string) =>
  tx.rows<{ unit: string; reason: 'assigned' | 'turnover'; due: string }>(
    `select u.id unit,case when u.assigned_housekeeper=$1 then 'assigned' else 'turnover' end reason,d.today due
     from units u join unit_types t on t.id=u.unit_type_id join properties p on p.id=t.property_id cross join organizations o
     cross join lateral (select local_today(coalesce(p.timezone,o.timezone)) today) d
     where u.status='active' and (u.assigned_housekeeper=$1 or (u.assigned_housekeeper is null and (u.housekeeping_status<>'clean'
       or exists(select from reservations r where r.assigned_unit_id=u.id and r.status='confirmed' and upper(r.stay_range)=d.today))))`,
    [user],
  )
/** Null means every property. Property owners get exactly the ones assigned to them, which may be none. */
export async function propertyScope(tx: Tx, user: string, role: string) {
  if (role !== 'property_owner') return null
  const list = await tx.rows<{ id: string }>(
    'select property_id id from member_properties where user_id=$1',
    [user],
  )
  return list.map((p) => p.id)
}
const flags = (role: string) => ({
  role,
  payments: Boolean(process.env.STRIPE_SECRET_KEY && process.env.APP_ORIGIN),
  vapid: process.env.VAPID_PUBLIC_KEY,
})
async function housekeeping(tx: Tx, user: string) {
  const tasks = await rooms(tx, user)
  const org = await tx.one(
    'select name,default_currency,null tax_percentage,null tourism_fee,null billing_status,local_today(timezone) today from organizations',
  )
  const units = await tx.rows(
    `select u.id,u.unit_number number,u.housekeeping_status clean,t.name room,t.id type,p.name property,p.city,null price,r.id plan
     from units u join unit_types t on t.id=u.unit_type_id join properties p on p.id=t.property_id
     join rate_plans r on r.unit_type_id=t.id and r.is_default where u.id=any($1::uuid[]) order by p.name,u.unit_number`,
    [tasks.map((t) => t.unit)],
  )
  return {
    ...flags('housekeeping'),
    payments: false,
    org,
    user,
    units,
    tasks,
    bookings: [],
    rates: [],
    messages: [],
    channels: [],
    logs: [],
    alerts: [],
    health: { pending: 0, failed: 0, stamp: null },
  }
}
export async function snapshot(tx: Tx, user: string, role: string) {
  if (role === 'housekeeping') return housekeeping(tx, user)
  const scope = await propertyScope(tx, user, role)
  const guests = role !== 'revenue_manager'
  const operations = ['owner', 'admin', 'front_desk'].includes(role)
  const org = await tx.one(
    'select name,default_currency,tax_percentage,tourism_fee,billing_status,local_today(timezone) today from organizations',
  )
  const units = await tx.rows(
    `select u.id,u.unit_number number,u.housekeeping_status clean,t.name room,t.id type,p.name property,p.city,r.base_price::float price,r.id plan
     from units u join unit_types t on t.id=u.unit_type_id join properties p on p.id=t.property_id join rate_plans r on r.unit_type_id=t.id and r.is_default
     where u.status='active' and ($1::uuid[] is null or p.id=any($1)) order by p.name,u.unit_number`,
    [scope],
  )
  const bookings = await tx.rows(
    `select id,assigned_unit_id unit,unit_type_id type,lower(stay_range) start,upper(stay_range) "end",case when $2 or status='blocked' then guest_first_name else 'Guest' end guest,
     channel_code channel,status,total_amount::float amount,amount_paid::float paid,currency from reservations
     where status in ('confirmed','hold','blocked','overbooked') and stay_range && daterange(current_date-180,current_date+550) and ($1::uuid[] is null or property_id=any($1)) order by lower(stay_range)`,
    [scope, guests],
  )
  const rates = await tx.rows(
    `select o.rate_plan_id plan,o.stay_date as day,o.price::float,o.min_stay min,o.closed_to_arrival cta,o.closed_to_departure ctd,o.stop_sell stop
     from daily_rate_overrides o join rate_plans r on r.id=o.rate_plan_id join unit_types t on t.id=r.unit_type_id
     where o.stay_date between current_date-180 and current_date+550 and ($1::uuid[] is null or t.property_id=any($1))`,
    [scope],
  )
  // The newest page only. Older history comes from /inbox.
  const messages = guests
    ? await tx.rows(
        `select * from (select m.reservation_id booking,m.body,m.sender,m.status,m.scheduled_at sent,m.attachment from messages m join reservations r on r.id=m.reservation_id
         where ($1::uuid[] is null or r.property_id=any($1)) order by m.scheduled_at desc,m.id desc limit 500) recent order by sent`,
        [scope],
      )
    : []
  const channels = await tx.rows(
    `select c.id,c.channel_code name,c.provider_code provider,c.status,count(distinct m.unit_type_id) filter(where m.sync_enabled)::int rooms,coalesce(avg(m.markup_percentage),0)::float markup
     from channel_connections c left join (channel_mappings m join unit_types t on t.id=m.unit_type_id and ($1::uuid[] is null or t.property_id=any($1))) on c.id=m.channel_connection_id
     where $2 or c.provider_code<>'mock' group by c.id having $1::uuid[] is null or count(m.id)>0 order by name`,
    [scope, !production()],
  )
  const logs = scope
    ? []
    : await tx.rows(
        "select channel_connection_id channel,direction,path,http_status code,latency_ms ms,response_payload->'tasks'->>0 task,created_at stamp from sync_audit_logs order by created_at desc limit 20",
      )
  const health = await tx.one(
    `select count(*) filter(where a.status in ('pending','processing','queued'))::int pending,
      (count(*) filter(where a.status='failed') + case when $1::uuid[] is null then (select count(*) from webhook_inbox where status='failed') else 0 end)::int failed,
      max(a.processed_at) filter(where a.status='completed') stamp
     from ari_outbox a join unit_types t on t.id=a.unit_type_id where $1::uuid[] is null or t.property_id=any($1)`,
    [scope],
  )
  const alerts = operations
    ? await tx.rows(
        'select id,severity,kind,message,created_at stamp from staff_alerts where acknowledged_at is null order by severity,created_at desc limit 50',
      )
    : []
  return {
    ...flags(role),
    health,
    org,
    user,
    units,
    bookings,
    rates,
    messages,
    channels,
    logs,
    alerts,
    tasks: [],
  }
}
/** A cheap fingerprint for live updates that says nothing the role could not already load. */
export async function pulse(tx: Tx, user: string, role: string) {
  if (role === 'housekeeping') {
    const { change } = await tx.one<{ change: string }>(
      `select md5(coalesce(string_agg(id::text||housekeeping_status,',' order by id),'')) change from units where id=any($1::uuid[])`,
      [(await rooms(tx, user)).map((r) => r.unit)],
    )
    return { pending: 0, failed: 0, stamp: null, booking: null, message: null, change }
  }
  const scope = await propertyScope(tx, user, role)
  return tx.one(
    `select count(*) filter(where a.status in ('pending','processing','queued'))::int pending,
      (count(*) filter(where a.status='failed') + case when $1::uuid[] is null then (select count(*) from webhook_inbox where status='failed') else 0 end)::int failed,
      max(a.processed_at) stamp,
      (select max(updated_at) from reservations where $1::uuid[] is null or property_id=any($1)) booking,
      case when $2 then (select max(m.created_at) from messages m join reservations r on r.id=m.reservation_id where $1::uuid[] is null or r.property_id=any($1)) end message
     from ari_outbox a join unit_types t on t.id=a.unit_type_id where $1::uuid[] is null or t.property_id=any($1)`,
    [scope, role !== 'revenue_manager'],
  )
}
