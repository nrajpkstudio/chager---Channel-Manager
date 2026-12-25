import { paymentLink } from './payments'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { assign, days, enqueue, prices, taxBreakdown } from '../../packages/ari-engine'
import type { Tx } from '../../packages/db'
import { deny, managers } from './auth'
const date = z.iso.date(),
  uuid = z.uuid(),
  name = z.string().trim().min(1).max(120)
const range = { unit: uuid, start: date, end: date }
const input = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('rate'),
    ...range,
    price: z.number().min(0).max(10000000),
    min: z.number().int().min(1).max(365),
    cta: z.boolean(),
    ctd: z.boolean(),
    stop: z.boolean(),
  }),
  z.object({ action: z.literal('book'), ...range, guest: name, email: z.email().optional() }),
  z.object({ action: z.literal('block'), ...range }),
  z.object({ action: z.literal('cancel'), id: uuid }),
  z.object({ action: z.literal('extend'), id: uuid, end: date }),
  z.object({ action: z.literal('sync') }),
  z.object({
    action: z.literal('property'),
    property: name,
    unit: name,
    room: name,
    price: z.number().positive(),
    city: name,
    address: name,
    country: z.string().length(2),
  }),
  z.object({ action: z.literal('clean'), id: uuid, value: z.enum(['clean', 'dirty', 'inspecting']) }),
  z.object({
    action: z.literal('reply'),
    id: uuid,
    body: z.string().trim().min(1).max(3000),
    attachment: z.url({ protocol: /^https$/ }).optional(),
    scheduled: z.iso.datetime().optional(),
  }),
  z.object({ action: z.literal('payment'), id: uuid }),
  z.object({ action: z.literal('read'), id: uuid }),
  z.object({ action: z.literal('tax'), tax: z.number().min(0).max(100), fee: z.number().min(0) }),
  z.object({ action: z.literal('markup'), id: uuid, percent: z.number().min(-99).max(999) }),
  z.object({
    action: z.literal('subscribe'),
    subscription: z.object({
      endpoint: z.url({
        protocol: /^https$/,
        hostname: /^(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|web\.push\.apple\.com)$/,
      }),
      keys: z.object({ auth: name, p256dh: z.string() }),
    }),
  }),
])
export async function snapshot(tx: Tx, user: string, role: string) {
  const org = await tx.one(
    'select name,default_currency,tax_percentage,tourism_fee,billing_status from organizations',
  )
  const units = await tx.rows(
    `select u.id,u.unit_number number,u.housekeeping_status clean,t.name room,t.id type,p.name property,p.city,r.base_price::float price,r.id plan from units u join unit_types t on t.id=u.unit_type_id join properties p on p.id=t.property_id join rate_plans r on r.unit_type_id=t.id and r.is_default where u.status='active' order by p.name,u.unit_number`,
  )
  const bookings = await tx.rows(
    `select id,assigned_unit_id unit,lower(stay_range) start,upper(stay_range) "end",guest_first_name guest,channel_code channel,status,total_amount::float amount,currency from reservations where status in ('confirmed','hold','blocked') and stay_range && daterange(current_date-180,current_date+550) order by lower(stay_range)`,
  )
  const rates = await tx.rows(
    `select rate_plan_id plan,stay_date as day,price::float,min_stay min,closed_to_arrival cta,closed_to_departure ctd,stop_sell stop from daily_rate_overrides where stay_date between current_date-180 and current_date+550`,
  )
  const messages = await tx.rows(
    `select reservation_id booking,body,sender,status,scheduled_at sent,attachment from messages order by scheduled_at`,
  )
  const channels = await tx.rows(
    `select c.id,c.channel_code name,c.provider_code provider,c.status,count(m.id)::int rooms,coalesce(avg(markup_percentage),0)::float markup from channel_connections c left join channel_mappings m on c.id=m.channel_connection_id group by c.id order by name`,
  )
  const logs = await tx.rows(
    'select direction,http_status code,latency_ms ms,created_at stamp from sync_audit_logs order by created_at desc limit 20',
  )
  return {
    org,
    user,
    role,
    units,
    bookings,
    rates,
    messages,
    channels,
    logs,
    payments: Boolean(process.env.STRIPE_SECRET_KEY && process.env.APP_ORIGIN),
    vapid: process.env.VAPID_PUBLIC_KEY,
  }
}
export async function mutate(tx: Tx, user: string, role: string, raw: unknown) {
  const a = input.parse(raw)
  const allowed: Record<string, string[]> = {
    front_desk: ['read', 'reply', 'payment', 'book', 'extend', 'cancel', 'block', 'subscribe'],
    revenue_manager: ['rate', 'markup', 'sync'],
    housekeeping: ['clean'],
  }
  if (!managers.includes(role) && !allowed[role]?.includes(a.action))
    throw deny('Insufficient access', 403)
  await tx.rows('insert into audit_events(actor,action,detail) values($1,$2,$3)', [
    user,
    a.action,
    { target: 'id' in a ? a.id : 'unit' in a ? a.unit : null },
  ])
  if (a.action === 'property') {
    const p = await tx.one<{ id: string }>(
      'insert into properties(name,city,country_code,address) values($1,$2,$3,$4) returning id',
      [a.property, a.city, a.country, a.address],
    )
    const t = await tx.one<{ id: string }>(
      'insert into unit_types(property_id,name) values($1,$2) returning id',
      [p.id, a.room],
    )
    await tx.rows(
      "insert into rate_plans(unit_type_id,name,base_price,is_default) values($1,'Flexible',$2,true)",
      [t.id, a.price],
    )
    await tx.rows('insert into units(unit_type_id,unit_number) values($1,$2)', [t.id, a.unit])
  } else if (a.action === 'sync' || a.action === 'markup') {
    if (a.action === 'sync') {
      await tx.rows(
        "update webhook_inbox set status='received',attempts=0,retry_at=now(),error_message=null where status='failed'",
      )
      await tx.rows("update ari_outbox set status='superseded' where status='failed'")
    }
    if (a.action === 'markup')
      await tx.rows('update channel_mappings set markup_percentage=$1 where channel_connection_id=$2', [
        a.percent,
        a.id,
      ])
    await tx.rows(
      "insert into ari_outbox(unit_type_id,start_date,end_date,reason) select id,current_date,current_date+364,'manual_sync' from unit_types",
    )
  } else if (a.action === 'rate' || a.action === 'book' || a.action === 'block') {
    const dates = days(a.start, a.end)
    const u = await tx.one<{ type: string; plan: string; tax: number; fee: number; currency: string }>(
      `select u.unit_type_id type,p.id plan,o.tax_percentage::float tax,o.tourism_fee::float fee,o.default_currency currency from units u join rate_plans p on p.unit_type_id=u.unit_type_id and p.is_default cross join organizations o where u.id=$1`,
      [a.unit],
    )
    if (a.action === 'rate') {
      await tx.rows(
        `insert into daily_rate_overrides(rate_plan_id,stay_date,price,min_stay,closed_to_arrival,closed_to_departure,stop_sell) select $1,d,$4,$5,$6,$7,$8 from generate_series($2::date,$3::date-1,interval '1 day') d
 on conflict(rate_plan_id,stay_date) do update set price=excluded.price,min_stay=excluded.min_stay,closed_to_arrival=excluded.closed_to_arrival,closed_to_departure=excluded.closed_to_departure,stop_sell=excluded.stop_sell,updated_at=now()`,
        [u.plan, a.start, a.end, a.price, a.min, a.cta, a.ctd, a.stop],
      )
      await enqueue(tx, u.type, a.start, a.end, 'rate_override')
    } else {
      const nights = await prices(tx, u.type, u.plan, a.start, a.end)
      const [departure] = await tx.rows(
        'select 1 from daily_rate_overrides where rate_plan_id=$1 and stay_date=$2 and closed_to_departure',
        [u.plan, a.end],
      )
      if (
        a.action === 'book' &&
        (departure ||
          nights.some((n) => n.rules?.stop_sell) ||
          nights[0].rules?.closed_to_arrival ||
          dates.length < (nights[0].rules?.min_stay ?? 1) ||
          dates.length > (nights[0].rules?.max_stay ?? 365))
      )
        throw deny('Stay conflicts with a rate restriction', 409)
      const total = taxBreakdown(
        nights.reduce((sum, n) => sum + n.rate, 0),
        u.tax,
        u.fee,
        dates.length,
      ).total
      const booked = await assign(tx, {
        type: u.type,
        unit: a.unit,
        plan: u.plan,
        start: a.start,
        end: a.end,
        guest: a.action === 'book' ? a.guest : 'Blocked',
        amount: a.action === 'book' ? total : 0,
        channel: 'Direct',
        currency: u.currency,
        email: a.action === 'book' ? a.email : undefined,
        status: a.action === 'book' ? 'confirmed' : 'blocked',
      })
      if (!booked) return { error: 'These dates are already occupied' }
    }
  } else if (a.action === 'cancel' || a.action === 'extend') {
    const b = await tx.one<{ type: string; plan: string; start: string; end: string; channel: string }>(
      `select unit_type_id type,rate_plan_id plan,lower(stay_range) start,upper(stay_range) "end",channel_code channel from reservations where id=$1 and status in ('hold','confirmed','blocked') for update`,
      [a.id],
    )
    if (b.channel !== 'Direct') throw deny('Manage this reservation through its booking channel', 409)
    if (a.action === 'cancel')
      await tx.rows("update reservations set status='cancelled',updated_at=now() where id=$1", [a.id])
    else {
      const extra = await prices(tx, b.type, b.plan, b.end, a.end)
      const o = await tx.one<{ tax: number; fee: number }>(
        'select tax_percentage::float tax,tourism_fee::float fee from organizations',
      )
      const amount = taxBreakdown(
        extra.reduce((s, n) => s + n.rate, 0),
        o.tax,
        o.fee,
        extra.length,
      ).total
      await tx.rows(
        'update reservations set stay_range=daterange(lower(stay_range),$2),total_amount=total_amount+$3,updated_at=now() where id=$1',
        [a.id, a.end, amount],
      )
    }
    await enqueue(tx, b.type, b.start, a.action === 'cancel' ? b.end : a.end, a.action)
  } else if (a.action === 'tax')
    await tx.rows('update organizations set tax_percentage=$1,tourism_fee=$2', [a.tax, a.fee])
  else if (a.action === 'clean')
    await tx.rows('update units set housekeeping_status=$1 where id=$2', [a.value, a.id])
  else if (a.action === 'subscribe')
    await tx.rows(
      'insert into subscriptions(endpoint,subscription) values($1,$2) on conflict(organization_id,endpoint) do update set subscription=excluded.subscription',
      [a.subscription.endpoint, a.subscription],
    )
  else if (a.action === 'read' || a.action === 'reply' || a.action === 'payment') {
    await tx.rows("update messages set status='read' where reservation_id=$1 and status='unread'", [
      a.id,
    ])
    if (a.action === 'payment')
      await tx.one(
        "insert into messages(reservation_id,thread_id,message_id,body,sender,status) select $1,thread_id,$2,$3,'host','queued' from messages where reservation_id=$1 limit 1 returning id",
        [a.id, randomUUID(), await paymentLink(tx, a.id)],
      )
    if (a.action === 'reply')
      await tx.one(
        "insert into messages(reservation_id,thread_id,message_id,body,sender,status,attachment,scheduled_at) select $1,thread_id,$2,$3,'host','queued',$4,coalesce($5,now()) from messages where reservation_id=$1 limit 1 returning id",
        [a.id, randomUUID(), a.body, a.attachment, a.scheduled],
      )
  }
  return { ok: true }
}
