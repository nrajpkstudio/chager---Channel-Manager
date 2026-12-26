import { randomUUID } from 'node:crypto'
import { changeSchema, canChange, type Change } from '@guestfrom/shared'
import {
  assign,
  shift,
  days,
  enqueue,
  enqueueRates,
  enqueueSale,
  horizon,
  localToday,
  publishAll,
  quote,
  type Problem,
} from '../../packages/ari-engine'
import { settle } from '../../packages/ari-engine/outbox'
import { addRule, removeRule } from '../../packages/ari-engine/rules'
import { audit, resolveAlert, type Origin } from '../../packages/audit'
import type { Tx } from '../../packages/db'
import { deny, managers } from './auth'
import { requireBilling } from './billing'
import { rooms } from './snapshot'
export { snapshot } from './snapshot'
const messages: Record<Problem, string> = {
  occupied: 'These dates are already occupied',
  guests: 'Too many guests for this room',
  past: 'These dates have already passed',
  restricted: 'Stay conflicts with a rate restriction',
}
/** Rate rules bend for a manager who asks. A full room, a full bed or a past date never does. */
function judge(problems: Problem[], role: string, override = false) {
  const bend = override && managers.includes(role)
  const problem = problems.find((p) => !(bend && p === 'restricted'))
  if (problem) throw deny(messages[problem], 409)
}
const reservationState = `select status,assigned_unit_id,lower(stay_range) arrival,upper(stay_range) departure,total_amount,currency,guest_first_name from reservations where id=$1`
/** The row an action touches, read before and after so the trail shows the actual change. */
async function state(tx: Tx, a: Change, target: string | null) {
  const read = async (sql: string, values: unknown[] = [target]) => (await tx.rows(sql, values))[0]
  switch (a.action) {
    case 'book':
    case 'block':
    case 'unblock':
    case 'cancel':
    case 'extend':
    case 'confirm':
    case 'move':
    case 'no_show':
      return target ? read(reservationState) : undefined
    case 'clean':
    case 'unit_update':
      return read(
        'select unit_number,status,housekeeping_status,assigned_housekeeper from units where id=$1',
      )
    case 'unit_type_update':
      return read('select name,max_occupancy,base_occupancy from unit_types where id=$1')
    case 'property_settings':
      return read(
        'select name,timezone,tax_percentage,tourism_fee,kind,address,city,region,postal_code from properties where id=$1',
      )
    case 'unit_type_add':
      return target ? read('select name,max_occupancy from unit_types where id=$1') : undefined
    case 'plan_add':
    case 'plan_update':
      return target ? read('select name,base_price from rate_plans where id=$1') : undefined
    case 'tax':
      return read('select tax_percentage,tourism_fee from organizations', [])
    case 'markup':
      return read(
        'select jsonb_object_agg(id,markup_percentage) markup from channel_mappings where channel_connection_id=$1',
      )
    case 'rate': {
      const { nights } = await tx.one<{ nights: Record<string, unknown> | null }>(
        `select jsonb_object_agg(o.stay_date,jsonb_build_array(o.price,o.min_stay,o.closed_to_arrival,o.closed_to_departure,o.stop_sell)) nights
         from daily_rate_overrides o join rate_plans p on p.id=o.rate_plan_id and p.is_default join units u on u.unit_type_id=p.unit_type_id
         where u.id=$1 and o.stay_date>=$2 and o.stay_date<$3`,
        [a.unit, a.start, a.end],
      )
      return nights ?? {}
    }
    case 'rule_add':
    case 'rule_remove':
      return target
        ? read('select kind,name,rrule,start_date,nights,price,active from recurring_rules where id=$1')
        : undefined
    case 'delivery_retry':
    case 'delivery_quarantine':
      return read('select status,http_status,resolved_at from ari_deliveries where id=$1')
    case 'webhook_retry':
    case 'webhook_quarantine':
      return read('select status,attempts,error_message from webhook_inbox where id=$1')
    default:
      return undefined
  }
}
export async function mutate(tx: Tx, user: string, role: string, raw: unknown, origin: Origin = {}) {
  const a = changeSchema.parse(raw)
  if (!canChange(role, a.action)) throw deny('Insufficient access', 403)
  const target = 'id' in a ? a.id : 'unit' in a && a.action !== 'property' ? a.unit : null
  const creates = ['book', 'block', 'rule_add', 'unit_type_add', 'plan_add'].includes(a.action)
  const before = await state(tx, a, creates ? null : target)
  const created = await apply(tx, user, role, a)
  await audit(tx, {
    ...origin,
    actor: user,
    action: a.action,
    target: created ?? target,
    before,
    after: await state(tx, a, created ?? target),
    detail:
      a.action === 'rates'
        ? { lines: a.lines }
        : a.action === 'block' && a.rooms
          ? { rooms: a.rooms }
          : 'override' in a && a.override
            ? { override: true }
            : undefined,
  })
  return { ok: true as const }
}
type Row = {
  type: string
  plan: string
  start: string
  end: string
  unit: string | null
  channel: string
  status: string
  adults: number
  children: number
}
const lock = (tx: Tx, id: string) =>
  tx.one<Row>(
    `select unit_type_id type,rate_plan_id plan,lower(stay_range) start,upper(stay_range) "end",assigned_unit_id unit,channel_code channel,status,adults,children
     from reservations where id=$1 and status in ('hold','confirmed','blocked','overbooked') for update`,
    [id],
  )
/** Applies one change and returns the id of anything it created. */
async function apply(tx: Tx, user: string, role: string, a: Change): Promise<string | undefined> {
  switch (a.action) {
    case 'property': {
      await requireBilling(tx)
      const p = await tx.one<{ id: string }>(
        'insert into properties(name,city,country_code,address,timezone) values($1,$2,$3,$4,$5) returning id',
        [a.property, a.city, a.country, a.address, a.timezone],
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
      return p.id
    }
    case 'property_settings': {
      const old = await tx.one<{
        name: string
        timezone: string | null
        tax: string | null
        fee: string | null
      }>(
        'select name,timezone,tax_percentage tax,tourism_fee fee from properties where id=$1 for update',
        [a.id],
      )
      const keep = <T>(next: T | undefined, now: T) => (next === undefined ? now : next)
      await tx.rows(
        `update properties set name=$2,timezone=$3,tax_percentage=$4,tourism_fee=$5,kind=coalesce($6,kind),email=coalesce($7,email),
         phone=coalesce($8,phone),address=coalesce($9,address),city=coalesce($10,city),region=coalesce($11,region),postal_code=coalesce($12,postal_code) where id=$1`,
        [
          a.id,
          a.property ?? old.name,
          keep(a.timezone, old.timezone),
          keep<number | string | null>(a.tax, old.tax),
          keep<number | string | null>(a.fee, old.fee),
          a.kind,
          a.email,
          a.phone,
          a.address,
          a.city,
          a.region,
          a.postal_code,
        ],
      )
      return
    }
    case 'unit_type_add': {
      await requireBilling(tx)
      const type = await tx.one<{ id: string }>(
        `insert into unit_types(property_id,name,max_occupancy,base_occupancy) select id,$2,$3,$3 from properties
         where id=$1 and not exists(select from unit_types where property_id=$1 and lower(name)=lower($2)) returning id`,
        [a.property, a.room, a.max_occupancy],
      )
      await tx.rows(
        "insert into rate_plans(unit_type_id,name,base_price,is_default) values($1,'Flexible',$2,true)",
        [type.id, a.price],
      )
      const added = await tx.rows(
        'insert into units(unit_type_id,unit_number) select $1,unnest($2::text[]) on conflict do nothing returning id',
        [type.id, a.units],
      )
      if (added.length !== a.units.length) throw deny('Give every unit its own number', 409)
      return type.id
    }
    case 'plan_add': {
      const [plan] = await tx.rows<{ id: string }>(
        `insert into rate_plans(unit_type_id,name,base_price) select id,$2,$3 from unit_types where id=$1
         and not exists(select from rate_plans where unit_type_id=$1 and lower(name)=lower($2)) returning id`,
        [a.type, a.plan, a.price],
      )
      if (!plan) throw deny('This room type already has a rate with this name', 409)
      return plan.id
    }
    case 'plan_update': {
      const plan = await tx.one<{ type: string; name: string }>(
        'select unit_type_id type,name from rate_plans where id=$1 for update',
        [a.id],
      )
      const [twin] = await tx.rows(
        'select id from rate_plans where unit_type_id=$1 and id<>$2 and lower(name)=lower($3)',
        [plan.type, a.id, a.plan ?? plan.name],
      )
      if (twin) throw deny('This room type already has a rate with this name', 409)
      await tx.rows(
        'update rate_plans set name=coalesce($2,name),base_price=coalesce($3,base_price) where id=$1',
        [a.id, a.plan, a.price],
      )
      if (a.price !== undefined) {
        const today = await localToday(tx, plan.type)
        await enqueueRates(tx, a.id, today, shift(today, horizon))
      }
      return
    }
    case 'unit_add': {
      await requireBilling(tx)
      const added = await tx.rows(
        'insert into units(unit_type_id,unit_number) select $1,unnest($2::text[]) on conflict do nothing returning id',
        [a.type, a.units],
      )
      if (added.length !== a.units.length) throw deny('A unit with this number already exists', 409)
      await capacityChanged(tx, a.type, 'units_added')
      return a.type
    }
    case 'unit_update': {
      const u = await tx.one<{
        type: string
        status: string
        number: string
        housekeeper: string | null
      }>(
        'select unit_type_id type,status,unit_number number,assigned_housekeeper housekeeper from units where id=$1 for update',
        [a.id],
      )
      if (a.status && a.status !== 'active' && u.status === 'active') {
        const [stay] = await tx.rows(
          `select r.id from reservations r where r.assigned_unit_id=$1 and r.status in ('hold','confirmed') and upper(r.stay_range)>
           (select local_today(coalesce(p.timezone,o.timezone)) from unit_types t join properties p on p.id=t.property_id cross join organizations o where t.id=$2) limit 1`,
          [a.id, u.type],
        )
        if (stay) throw deny('Move its current and future stays first', 409)
      }
      await tx.rows('update units set unit_number=$2,status=$3,assigned_housekeeper=$4 where id=$1', [
        a.id,
        a.unit ?? u.number,
        a.status ?? u.status,
        a.housekeeper === undefined ? u.housekeeper : a.housekeeper,
      ])
      if (a.status && a.status !== u.status) await capacityChanged(tx, u.type, 'unit_status')
      return
    }
    case 'unit_type_update':
      await tx.one(
        'update unit_types set name=coalesce($2,name),max_occupancy=coalesce($3,max_occupancy),base_occupancy=coalesce($4,base_occupancy) where id=$1 returning id',
        [a.id, a.room, a.max_occupancy, a.base_occupancy],
      )
      return
    case 'sync':
      // Failures stay visible until a newer delivery to the same destination actually succeeds.
      await publishAll(tx, 'manual_sync')
      return
    case 'markup':
      await tx.rows('update channel_mappings set markup_percentage=$1 where channel_connection_id=$2', [
        a.percent,
        a.id,
      ])
      await publishAll(tx, 'markup')
      return
    case 'rate': {
      days(a.start, a.end)
      const u = await room(tx, a.unit)
      await tx.rows(
        `insert into daily_rate_overrides(rate_plan_id,stay_date,price,min_stay,closed_to_arrival,closed_to_departure,stop_sell) select $1,d,$4,$5,$6,$7,$8 from generate_series($2::date,$3::date-1,interval '1 day') d
 on conflict(rate_plan_id,stay_date) do update set price=excluded.price,min_stay=excluded.min_stay,max_stay=greatest(daily_rate_overrides.max_stay,excluded.min_stay),closed_to_arrival=excluded.closed_to_arrival,closed_to_departure=excluded.closed_to_departure,stop_sell=excluded.stop_sell,rule_id=null,updated_at=now()`,
        [u.plan, a.start, a.end, a.price, a.min, a.cta, a.ctd, a.stop],
      )
      await enqueueRates(tx, u.plan, a.start, a.end)
      return
    }
    case 'rates': {
      for (const l of a.lines) {
        days(l.start, l.end)
        await tx.one('select id from rate_plans where id=$1', [l.plan])
        // A longest stay can never be shorter than the shortest one, so whichever was not asked for gives way.
        await tx.rows(
          `insert into daily_rate_overrides(rate_plan_id,stay_date,price,min_stay,max_stay,closed_to_arrival,closed_to_departure,stop_sell)
           select $1,d,$4,coalesce($5,1),coalesce($6,365),coalesce($7,false),coalesce($8,false),coalesce($9,false) from generate_series($2::date,$3::date-1,interval '1 day') d
           on conflict(rate_plan_id,stay_date) do update set price=coalesce($4,daily_rate_overrides.price),
             min_stay=coalesce($5,least(daily_rate_overrides.min_stay,coalesce($6,365))),max_stay=coalesce($6,greatest(daily_rate_overrides.max_stay,coalesce($5,1))),
             closed_to_arrival=coalesce($7,daily_rate_overrides.closed_to_arrival),closed_to_departure=coalesce($8,daily_rate_overrides.closed_to_departure),
             stop_sell=coalesce($9,daily_rate_overrides.stop_sell),rule_id=case when $4::numeric is null then daily_rate_overrides.rule_id end,updated_at=now()`,
          [l.plan, l.start, l.end, l.price, l.min, l.max, l.cta, l.ctd, l.stop],
        )
        await enqueueRates(tx, l.plan, l.start, l.end)
      }
      return
    }
    case 'book': {
      const u = await room(tx, a.unit)
      const guests = { adults: a.adults ?? 1, children: a.children ?? 0 }
      const q = await quote(tx, { ...u, ...guests, unit: a.unit, start: a.start, end: a.end })
      judge(q.problems, role, a.override)
      const booked = await assign(tx, {
        ...u,
        ...guests,
        unit: a.unit,
        start: a.start,
        end: a.end,
        guest: a.guest,
        amount: q.total,
        channel: 'Direct',
        currency: q.currency,
        email: a.email,
        status: a.hold ? 'hold' : 'confirmed',
        hold: a.hold,
      })
      if (!booked) throw deny(messages.occupied, 409)
      return booked.id
    }
    case 'block': {
      const u = await room(tx, a.unit)
      const block = (unit?: string) =>
        assign(tx, {
          ...u,
          unit,
          start: a.start,
          end: a.end,
          guest: 'Blocked',
          amount: 0,
          channel: 'Direct',
          currency: u.currency,
          status: 'blocked',
        })
      const first = await block(a.unit)
      if (!first) throw deny(messages.occupied, 409)
      for (let n = 1; n < (a.rooms ?? 1); n++)
        if (!(await block())) throw deny(`Only ${n} of these rooms are free on all these nights`, 409)
      return first.id
    }
    case 'unblock': {
      // Only release the selected night, preserving both sides of a longer block.
      const [block] = await tx.rows<{ type: string; start: string; end: string }>(
        `select unit_type_id type,lower(stay_range) start,upper(stay_range) "end"
       from reservations where id=$1 and status='blocked' and channel_code='Direct'
       and stay_range @> $2::date for update`,
        [a.id, a.day],
      )
      if (!block) throw deny('Block no longer available', 409)
      const next = shift(a.day, 1)
      if (block.start === a.day && next === block.end) {
        await tx.rows("update reservations set status='cancelled',updated_at=now() where id=$1", [a.id])
      } else {
        const left = block.start < a.day
        await tx.rows(
          'update reservations set stay_range=daterange($2,$3),updated_at=now() where id=$1',
          [a.id, left ? block.start : next, left ? a.day : block.end],
        )
        if (left && next < block.end)
          await tx.rows(
            `insert into reservations(property_id,unit_type_id,assigned_unit_id,rate_plan_id,channel_code,status,stay_range,guest_first_name,total_amount,currency)
         select property_id,unit_type_id,assigned_unit_id,rate_plan_id,channel_code,status,daterange($2,$3),guest_first_name,0,currency
         from reservations where id=$1`,
            [a.id, next, block.end],
          )
      }
      await enqueue(tx, block.type, a.day, next, 'unblock')
      return
    }
    case 'confirm': {
      const b = await tx.one<{ expired: boolean; type: string; start: string; end: string }>(
        `select hold_expires_at<=now() expired,unit_type_id type,lower(stay_range) start,upper(stay_range) "end" from reservations where id=$1 and status='hold' for update`,
        [a.id],
      )
      if (b.expired) throw deny('This hold has expired', 409)
      await tx.rows(
        "update reservations set status='confirmed',hold_expires_at=null,updated_at=now() where id=$1",
        [a.id],
      )
      await enqueue(tx, b.type, b.start, b.end, 'confirmed')
      return
    }
    case 'cancel': {
      const b = await lock(tx, a.id)
      if (b.channel !== 'Direct') throw deny('Manage this reservation through its booking channel', 409)
      await tx.rows("update reservations set status='cancelled',updated_at=now() where id=$1", [a.id])
      await enqueue(tx, b.type, b.start, b.end, 'cancel')
      return
    }
    case 'extend': {
      const b = await lock(tx, a.id)
      if (b.channel !== 'Direct') throw deny('Manage this reservation through its booking channel', 409)
      const q = await quote(tx, {
        ...b,
        unit: b.unit ?? undefined,
        end: a.end,
        from: b.end,
        exclude: a.id,
      })
      const blocked = b.status === 'blocked'
      judge(blocked ? q.problems.filter((p) => p === 'occupied') : q.problems, role, a.override)
      await tx.rows(
        'update reservations set stay_range=daterange(lower(stay_range),$2),total_amount=total_amount+$3,updated_at=now() where id=$1',
        [a.id, a.end, blocked ? 0 : q.total],
      )
      await enqueueSale(tx, b.type, b.start, a.end, 'extend')
      return
    }
    case 'move': {
      const b = await lock(tx, a.id)
      if (b.status === 'blocked') throw deny('Unblock these dates instead', 409)
      const u = await room(tx, a.unit)
      const { property } = await tx.one<{ property: string }>(
        'select t.property_id property from unit_types t join reservations r on r.property_id=t.property_id where t.id=$1 and r.id=$2',
        [u.type, a.id],
      )
      const q = await quote(tx, {
        ...u,
        unit: a.unit,
        start: b.start,
        end: b.end,
        adults: b.adults,
        children: b.children,
        exclude: a.id,
      })
      // The stay is already sold, so its dates stand. A different room type still has to accept it.
      judge(
        q.problems.filter((p) => p !== 'past' && (p !== 'restricted' || u.type !== b.type)),
        role,
        a.override,
      )
      await tx.rows(
        `update reservations set assigned_unit_id=$2,unit_type_id=$3,rate_plan_id=$4,property_id=$5,
         status=case when status='overbooked' then 'confirmed' else status end,updated_at=now() where id=$1`,
        [a.id, a.unit, u.type, u.plan, property],
      )
      await resolveAlert(tx, 'overbooked', a.id, user)
      for (const type of new Set([b.type, u.type]))
        await enqueueSale(tx, type, b.start, b.end, 'room_move')
      return
    }
    case 'no_show': {
      const b = await lock(tx, a.id)
      const { due } = await tx.one<{ due: boolean }>(
        `select $2::date<=local_today(coalesce(p.timezone,o.timezone)) due from unit_types t join properties p on p.id=t.property_id cross join organizations o where t.id=$1`,
        [b.type, b.start],
      )
      if (b.status !== 'confirmed' || !due)
        throw deny('Only an arrival that is due can be a no-show', 409)
      await tx.rows("update reservations set status='no_show',updated_at=now() where id=$1", [a.id])
      await enqueue(tx, b.type, b.start, b.end, 'no_show')
      return
    }
    case 'rule_add':
      return addRule(tx, { ...a, ...(await room(tx, a.unit)) })
    case 'rule_remove':
      await removeRule(tx, a.id)
      return
    case 'tax':
      await tx.rows('update organizations set tax_percentage=$1,tourism_fee=$2', [a.tax, a.fee])
      return
    case 'clean':
      if (role === 'housekeeping' && !(await rooms(tx, user)).some((r) => r.unit === a.id))
        throw deny('This room is not on your list', 403)
      await tx.one('update units set housekeeping_status=$1 where id=$2 returning id', [a.value, a.id])
      return
    case 'subscribe':
      await tx.rows(
        'insert into subscriptions(endpoint,subscription,user_id) values($1,$2,$3) on conflict(organization_id,endpoint) do update set subscription=excluded.subscription,user_id=excluded.user_id',
        [a.subscription.endpoint, a.subscription, user],
      )
      return
    case 'alert_ack':
      await tx.one(
        'update staff_alerts set acknowledged_at=now(),acknowledged_by=$2 where id=$1 and acknowledged_at is null returning id',
        [a.id, user],
      )
      return
    case 'delivery_retry': {
      const d = await tx.one<{ type: string; start: string; end: string }>(
        `select unit_type_id type,start_date start,end_date "end" from ari_deliveries
         where id=$1 and status in ('failed','quarantined') and resolved_at is null and channel_connection_id is not null for update`,
        [a.id],
      )
      await tx.rows(
        "insert into ari_outbox(unit_type_id,start_date,end_date,reason,target_delivery) values($1,$2,$3,'delivery_retry',$4)",
        [d.type, d.start, d.end, a.id],
      )
      return
    }
    case 'delivery_quarantine': {
      await tx.one(
        "update ari_deliveries set status='quarantined',updated_at=now() where id=$1 and status='failed' and resolved_at is null returning id",
        [a.id],
      )
      await settle(tx, user)
      return
    }
    case 'webhook_retry':
      await tx.one(
        "update webhook_inbox set status='received',attempts=0,retry_at=now() where id=$1 and status in ('failed','quarantined') returning id",
        [a.id],
      )
      return
    case 'webhook_quarantine':
      await tx.one(
        "update webhook_inbox set status='quarantined' where id=$1 and status='failed' returning id",
        [a.id],
      )
      await settle(tx, user)
      return
    case 'payment':
      throw deny('Payment links are created outside the change transaction', 409)
    case 'read':
    case 'reply':
      await tx.one('select id from reservations where id=$1', [a.id])
      await tx.rows("update messages set status='read' where reservation_id=$1 and status='unread'", [
        a.id,
      ])
      if (a.action === 'reply') await say(tx, a.id, a.body, a.attachment, a.scheduled)
      return
  }
}
/** Queues a host message on the guest's own thread. */
export const say = (tx: Tx, booking: string, body: string, attachment?: string, scheduled?: string) =>
  tx.one(
    "insert into messages(reservation_id,thread_id,message_id,body,sender,status,attachment,scheduled_at) select $1,thread_id,$2,$3,'host','queued',$4,coalesce($5,now()) from messages where reservation_id=$1 limit 1 returning id",
    [booking, randomUUID(), body, attachment, scheduled],
  )
const room = (tx: Tx, unit: string) =>
  tx.one<{ type: string; plan: string; currency: string }>(
    `select u.unit_type_id type,p.id plan,o.default_currency currency from units u join rate_plans p on p.unit_type_id=u.unit_type_id and p.is_default cross join organizations o where u.id=$1`,
    [unit],
  )
async function capacityChanged(tx: Tx, type: string, reason: string) {
  await tx.rows(
    `insert into ari_outbox(unit_type_id,start_date,end_date,reason) select t.id,d.today,d.today+$3::int-1,$2 from unit_types t join properties p on p.id=t.property_id cross join organizations o
     cross join lateral (select local_today(coalesce(p.timezone,o.timezone)) today) d where t.id=$1`,
    [type, reason, horizon],
  )
}
