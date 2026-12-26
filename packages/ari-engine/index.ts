import Decimal from 'decimal.js'
import { z } from 'zod'
import type { Tx } from '../db'
import { alert } from '../audit'
export function shift(day: string, n: number) {
  const d = new Date(z.iso.date().parse(day))
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}
export function days(start: string, end: string) {
  const n = (Date.parse(z.iso.date().parse(end)) - Date.parse(z.iso.date().parse(start))) / 86400000
  if (n < 1 || n > 730) throw RangeError('Select between 1 and 730 nights')
  return Array.from({ length: n }, (_, i) => shift(start, i))
}
export interface RatePlanNode {
  id: string
  parentRatePlanId: string | null
  derivationType: 'percentage' | 'fixed_amount' | null
  derivationValue: number | null
}
interface Rule {
  markupPercentage: number
  fixedFeeAddition: number
  currencyRounding: 'nearest_integer' | 'two_decimals'
  digits?: number
}
export const currencyDigits = (currency: string) =>
  new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ??
  2
const round = (value: Decimal, digits = 2) => value.toDecimalPlaces(digits, Decimal.ROUND_HALF_UP)
export function resolveChannelPrice(
  day: string,
  id: string,
  graph: Map<string, RatePlanNode>,
  rates: Map<string, number>,
  rule: Rule,
) {
  const seen = new Set<string>(),
    chain: RatePlanNode[] = []
  let current: string | null = id
  while (current) {
    if (seen.has(current)) throw Error('Circular rate derivation at ' + current)
    const node: RatePlanNode | undefined = graph.get(current)
    if (!node) throw Error('Missing plan ' + current)
    seen.add(current)
    chain.unshift(node)
    current = node.parentRatePlanId
  }
  let price: Decimal | undefined
  for (const node of chain) {
    const rate = rates.get(node.id + ':' + day)
    if (rate !== undefined) {
      price = new Decimal(rate)
      continue
    }
    if (!price) throw Error('Missing base rate')
    if (node.derivationValue === null || !node.derivationType) throw Error('Incomplete derivation')
    const delta = new Decimal(node.derivationValue)
    price = node.derivationType === 'percentage' ? price.mul(delta.div(100).plus(1)) : price.plus(delta)
  }
  if (!price) throw Error('Empty graph')
  const amount = price
    .mul(new Decimal(rule.markupPercentage).div(100).plus(1))
    .plus(rule.fixedFeeAddition)
  if (!amount.isFinite() || amount.lt(0)) throw Error('Invalid amount')
  return (
    rule.currencyRounding === 'nearest_integer' ? amount.ceil() : round(amount, rule.digits)
  ).toNumber()
}
export function taxBreakdown(amount: number, percent: number, fee: number, nights: number, digits = 2) {
  const net = round(new Decimal(amount), digits)
  const tax = round(net.mul(percent).div(100), digits)
  const tourism = round(new Decimal(fee).mul(nights), digits)
  return {
    tax: tax.toNumber(),
    tourism: tourism.toNumber(),
    total: net.plus(tax).plus(tourism).toNumber(),
  }
}
const live = "('confirmed','hold','blocked')"
export async function availability(tx: Tx, type: string, start: string, end: string) {
  days(start, end)
  // A night with an unplaced overbooked guest is closed, whatever else is free.
  return tx.rows<{ day: string; available: number }>(
    `
 select d::date as day,case when exists(select from reservations o where o.unit_type_id=$1 and o.status='overbooked' and o.stay_range @> d::date)
 then 0 else count(u.id)::int end as available from generate_series($2::date,$3::date-1,'1 day') d
 left join units u on u.unit_type_id=$1 and u.status='active' and not exists (
 select from reservations r where r.assigned_unit_id=u.id and r.status in ${live} and r.stay_range @> d::date)
 group by d order by d`,
    [type, start, end],
  )
}
/** Rooms that can host the whole stay. With roomMoves the guest may change doors, so the scarcest night decides. */
export async function stayAvailability(
  tx: Tx,
  type: string,
  start: string,
  end: string,
  { roomMoves = false } = {},
) {
  const nights = await availability(tx, type, start, end)
  const scarcest = Math.min(...nights.map((n) => n.available))
  if (roomMoves || scarcest === 0) return scarcest
  const { free } = await tx.one<{ free: number }>(
    `select count(*)::int free from units u where u.unit_type_id=$1 and u.status='active' and not exists(
     select from reservations r where r.assigned_unit_id=u.id and r.status in ${live} and r.stay_range && daterange($2,$3))`,
    [type, start, end],
  )
  return free
}
const gap = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 86400000
/**
 * Nightly counts plus, where they would mislead, the longest stay one door can take from that arrival.
 * longest is set only if another door is free when that run ends, since otherwise the count already says no.
 */
export async function sellable(tx: Tx, type: string, start: string, end: string) {
  const nights = await availability(tx, type, start, end)
  const doors = await tx.rows<{ stays: [string, string][] }>(
    `select coalesce(jsonb_agg(jsonb_build_array(lower(r.stay_range),upper(r.stay_range)) order by lower(r.stay_range))
       filter(where r.id is not null),'[]') stays
     from units u left join reservations r on r.assigned_unit_id=u.id and r.status in ${live} and upper(r.stay_range)>$2::date
     where u.unit_type_id=$1 and u.status='active' group by u.id`,
    [type, start],
  )
  const free = (day: string) => doors.filter((d) => !d.stays.some(([a, b]) => a <= day && day < b))
  return nights.map((night) => {
    if (doors.length < 2 || !night.available) return { ...night, longest: undefined }
    const runs = free(night.day).map((d) => {
      const next = d.stays.find(([a]) => a > night.day)
      return next ? gap(night.day, next[0]) : Infinity
    })
    const longest = Math.max(...runs)
    const misleading = Number.isFinite(longest) && free(shift(night.day, longest)).length > 0
    return { ...night, longest: misleading ? longest : undefined }
  })
}
export const localToday = async (tx: Tx, type: string) =>
  (
    await tx.one<{ today: string }>(
      `select local_today(coalesce(p.timezone,o.timezone)) today from unit_types t join properties p on p.id=t.property_id cross join organizations o where t.id=$1`,
      [type],
    )
  ).today
/** How many nights ahead are published, counted from today. */
export const horizon = 500
/** Republishes every night up to the horizon, from each property's own today. */
export const publishAll = (
  tx: Tx,
  reason: string,
  { property = null, plan = null }: { property?: string | null; plan?: string | null } = {},
) =>
  tx.rows(
    `insert into ari_outbox(unit_type_id,rate_plan_id,start_date,end_date,reason)
     select t.id,$4::uuid,d.today,d.today+$2::int-1,$1 from unit_types t join properties p on p.id=t.property_id cross join organizations o
     cross join lateral (select local_today(coalesce(p.timezone,o.timezone)) today) d
     where ($3::uuid is null or p.id=$3) and ($4::uuid is null or t.id=(select unit_type_id from rate_plans where id=$4))`,
    [reason, horizon, property, plan],
  )
/** Queues a price or rule change for one rate plan and every plan whose price follows it. */
export const enqueueRates = (
  tx: Tx,
  plan: string,
  start: string,
  end: string,
  reason = 'rate_override',
) =>
  tx.rows(
    `with recursive family as (select id,unit_type_id from rate_plans where id=$1
       union select p.id,p.unit_type_id from rate_plans p join family f on p.parent_rate_plan_id=f.id)
     insert into ari_outbox(unit_type_id,rate_plan_id,start_date,end_date,reason) select unit_type_id,id,$2,$3::date-1,$4 from family`,
    [plan, start, end, reason],
  )
export async function enqueue(
  tx: Tx,
  type: string,
  start: string,
  end: string,
  reason: string,
  plan: string | null = null,
) {
  await tx.rows(
    'insert into ari_outbox(unit_type_id,rate_plan_id,start_date,end_date,reason) values($1,$2,$3,$4::date-1,$5)',
    [type, plan, start, end, reason],
  )
}
/** As enqueue, for a stay or block. A night that has just sold out does not wait its turn. */
export async function enqueueSale(tx: Tx, type: string, start: string, end: string, reason: string) {
  const full = (await availability(tx, type, start, end)).some((n) => n.available <= 0)
  await enqueue(tx, type, start, end, full ? 'sold_out' : reason)
}
export interface Booking {
  type: string
  unit?: string
  start: string
  end: string
  guest: string
  amount: number
  channel: string
  status: 'confirmed' | 'blocked' | 'hold'
  external?: string
  currency?: string
  email?: string
  phone?: string
  adults?: number
  children?: number
  raw?: unknown
  plan?: string
  existing?: string
  prefer?: string
  hold?: number
  revision?: number
  updatedAt?: string
}
export type Problem = 'past' | 'guests' | 'restricted' | 'occupied'
export interface StayRequest {
  type: string
  plan: string
  start: string
  end: string
  unit?: string
  adults?: number
  children?: number
  /** Reservation being changed, whose own nights do not count against it. */
  exclude?: string
  /** First night being added. Nights before it were already sold and keep their price. */
  from?: string
}
/** Every direct booking, extension and room move is judged here, so the rules cannot drift apart. */
export async function quote(tx: Tx, r: StayRequest) {
  const from = r.from ?? r.start
  const length = days(r.start, r.end).length,
    added = days(from, r.end)
  const place = await tx.one<{
    today: string
    max: number
    base: number
    tax: number
    fee: number
    currency: string
  }>(
    `select local_today(coalesce(p.timezone,o.timezone)) today,t.max_occupancy max,coalesce(t.base_occupancy,t.max_occupancy) base,
      coalesce(p.tax_percentage,o.tax_percentage)::float tax,coalesce(p.tourism_fee,o.tourism_fee)::float fee,o.default_currency currency
     from unit_types t join properties p on p.id=t.property_id cross join organizations o where t.id=$1`,
    [r.type],
  )
  const digits = currencyDigits(place.currency)
  const nights = await prices(tx, r.type, r.plan, from, r.end, { ...plain, digits })
  const edges = await tx.rows<{ day: string; min: number; max: number; cta: boolean; ctd: boolean }>(
    `select stay_date as day,min_stay min,max_stay max,closed_to_arrival cta,closed_to_departure ctd
     from daily_rate_overrides where rate_plan_id=$1 and stay_date in ($2,$3)`,
    [r.plan, r.start, r.end],
  )
  const arrival = edges.find((e) => e.day === r.start),
    departure = edges.find((e) => e.day === r.end)
  const people = (r.adults ?? 1) + (r.children ?? 0)
  const problems: Problem[] = []
  if (from < place.today) problems.push('past')
  if (people > place.max) problems.push('guests')
  if (
    (!r.from && arrival?.cta) ||
    departure?.ctd ||
    length < (arrival?.min ?? 1) ||
    length > (arrival?.max ?? 365) ||
    nights.some((n) => n.rules?.stop_sell)
  )
    problems.push('restricted')
  const { free } = await tx.one<{ free: number }>(
    `select count(*)::int free from units u where u.unit_type_id=$1 and u.status='active' and ($4::uuid is null or u.id=$4) and not exists(
     select from reservations r where r.assigned_unit_id=u.id and r.status in ${live} and r.stay_range && daterange($2,$3) and r.id is distinct from $5)`,
    [r.type, r.start, r.end, r.unit ?? null, r.exclude ?? null],
  )
  if (!free) problems.push('occupied')
  const extra = Math.max(0, people - place.base)
  const subtotal = nights
    .reduce(
      (sum, n) => sum.plus(n.rate).plus(new Decimal(n.rules?.extra_guest_fee ?? 0).mul(extra)),
      new Decimal(0),
    )
    .toNumber()
  return {
    problems,
    free,
    currency: place.currency,
    digits,
    subtotal,
    ...taxBreakdown(subtotal, place.tax, place.fee, added.length, digits),
  }
}
async function write(tx: Tx, b: Booking, property: string, unit: string | null, status: string) {
  const values = [
    property,
    b.type,
    unit,
    b.channel,
    b.external,
    status,
    b.start,
    b.end,
    b.guest,
    b.amount,
    b.currency ?? 'USD',
    b.email,
    b.phone,
    b.adults ?? 1,
    b.children ?? 0,
    b.raw,
    b.plan,
    b.revision,
    b.updatedAt,
    b.hold,
  ]
  return b.existing
    ? tx.one<{ id: string }>(
        `update reservations set property_id=$1,unit_type_id=$2,assigned_unit_id=$3,channel_code=$4,external_reservation_id=$5,status=$6,stay_range=daterange($7,$8),guest_first_name=$9,total_amount=$10,currency=$11,guest_email=$12,guest_phone=$13,adults=$14,children=$15,raw_ota_payload=$16,rate_plan_id=$17,ota_revision=$18,ota_updated_at=$19,hold_expires_at=now()+$20::int*interval '1 minute',updated_at=now() where id=$21 returning id`,
        [...values, b.existing],
      )
    : tx.one<{ id: string }>(
        `insert into reservations(property_id,unit_type_id,assigned_unit_id,channel_code,external_reservation_id,status,stay_range,guest_first_name,total_amount,currency,guest_email,guest_phone,adults,children,raw_ota_payload,rate_plan_id,ota_revision,ota_updated_at,hold_expires_at)
 values($1,$2,$3,$4,$5,$6,daterange($7,$8),$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,now()+$20::int*interval '1 minute') returning id`,
        values,
      )
}
const propertyOf = async (tx: Tx, type: string) =>
  (await tx.one<{ id: string }>('select property_id id from unit_types where id=$1', [type])).id
/** Remembers a cancellation that arrived first, so the late confirmation cannot create the stay. */
export async function tombstone(tx: Tx, b: Booking) {
  await write(tx, b, await propertyOf(tx, b.type), null, 'cancelled')
}
/** The channel has already promised this stay. Keep it without a room, stop selling its nights and tell staff. */
export async function overbook(tx: Tx, b: Booking) {
  const { id } = await write(tx, b, await propertyOf(tx, b.type), null, 'overbooked')
  await enqueue(tx, b.type, b.start, b.end, 'overbooked')
  await alert(
    tx,
    'high',
    'overbooked',
    id,
    `${b.channel} booking ${b.start} to ${b.end} has no free room. Move a stay or rehouse the guest.`,
  )
  return { id, unit: null }
}
export async function assign(tx: Tx, b: Booking) {
  days(b.start, b.end)
  // Bookings for one room type take turns. Checking overlaps side by side can deadlock and lose one of them.
  await tx.rows('select pg_advisory_xact_lock(hashtextextended($1,0))', ['assign:' + b.type])
  const candidates = await tx.rows<{ id: string; property_id: string }>(
    `
 select u.id,t.property_id from units u join unit_types t on t.id=u.unit_type_id
 where u.unit_type_id=$1 and u.status='active' and ($4::uuid is null or u.id=$4)
 and not exists(select from reservations r where r.assigned_unit_id=u.id and r.status in ('hold','confirmed','blocked') and r.stay_range && daterange($2,$3))
 order by (u.id=$5) desc nulls last,(select count(*) from reservations r where r.assigned_unit_id=u.id and r.status in ('hold','confirmed','blocked')
 and (upper(r.stay_range)=$2 or lower(r.stay_range)=$3)) desc,u.unit_number,u.id`,
    [b.type, b.start, b.end, b.unit ?? null, b.prefer ?? null],
  )
  for (const room of candidates) {
    await tx.rows('savepoint assignment')
    try {
      const { id } = await write(tx, b, room.property_id, room.id, b.status)
      await tx.rows('release savepoint assignment')
      await enqueueSale(tx, b.type, b.start, b.end, b.status)
      return { id, unit: room.id }
    } catch (e) {
      if ((e as { code?: string }).code !== '23P01') throw e
      await tx.rows('rollback to savepoint assignment')
    }
  }
  await tx.rows(
    "insert into audit_events(actor,action,detail) values('engine','capacity_conflict',$1)",
    [{ type: b.type, start: b.start, end: b.end }],
  )
  await enqueue(tx, b.type, b.start, b.end, 'capacity_conflict')
  return null
}
const plain: Rule = { markupPercentage: 0, fixedFeeAddition: 0, currencyRounding: 'two_decimals' }
export async function prices(
  tx: Tx,
  type: string,
  plan: string,
  start: string,
  end: string,
  rule: Rule = plain,
) {
  const plans = await tx.rows<RatePlanNode & { base: number }>(
    `select id,parent_rate_plan_id as "parentRatePlanId",derivation_type as "derivationType",derivation_value::float as "derivationValue",base_price::float base from rate_plans where unit_type_id=$1`,
    [type],
  )
  const daily = await tx.rows<{
    rate_plan_id: string
    stay_date: string
    price: number | null
    min_stay: number
    max_stay: number
    closed_to_arrival: boolean
    closed_to_departure: boolean
    stop_sell: boolean
    extra_guest_fee: string | null
  }>(
    `select o.*,o.price::float as price from daily_rate_overrides o join rate_plans p on p.id=o.rate_plan_id where p.unit_type_id=$1 and stay_date>=$2 and stay_date<$3`,
    [type, start, end],
  )
  const graph = new Map(plans.map((p) => [p.id, p])),
    rates = new Map<string, number>()
  const dates = days(start, end)
  for (const p of plans)
    if (!p.parentRatePlanId) for (const day of dates) rates.set(p.id + ':' + day, p.base)
  for (const o of daily) if (o.price !== null) rates.set(o.rate_plan_id + ':' + o.stay_date, o.price)
  return dates.map((day) => ({
    day,
    rate: resolveChannelPrice(day, plan, graph, rates, rule),
    rules: daily.find((o) => o.stay_date === day && o.rate_plan_id === plan),
  }))
}
