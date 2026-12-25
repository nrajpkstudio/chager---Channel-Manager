import Decimal from 'decimal.js'
import { z } from 'zod'
import type { Tx } from '../db'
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
}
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
    rule.currencyRounding === 'nearest_integer'
      ? amount.ceil()
      : amount.toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
  ).toNumber()
}
export function taxBreakdown(amount: number, percent: number, fee: number, nights: number) {
  const tax = new Decimal(amount).mul(percent).div(100).toDP(2, Decimal.ROUND_HALF_UP)
  const tourism = new Decimal(fee).mul(nights).toDP(2)
  return {
    tax: tax.toNumber(),
    tourism: tourism.toNumber(),
    total: tax.plus(tourism).plus(amount).toNumber(),
  }
}
export async function availability(tx: Tx, type: string, start: string, end: string) {
  days(start, end)
  return tx.rows<{ day: string; available: number }>(
    `
 select d::date as day,count(u.id)::int as available from generate_series($2::date,$3::date-1,'1 day') d
 left join units u on u.unit_type_id=$1 and u.status='active' and not exists (
 select from reservations r where r.assigned_unit_id=u.id and r.status in ('confirmed','hold','blocked') and r.stay_range @> d::date)
 group by d order by d`,
    [type, start, end],
  )
}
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
}
export async function assign(tx: Tx, b: Booking) {
  days(b.start, b.end)
  const candidates = await tx.rows<{ id: string; property_id: string }>(
    `
 select u.id,t.property_id from units u join unit_types t on t.id=u.unit_type_id
 where u.unit_type_id=$1 and u.status='active' and ($4::uuid is null or u.id=$4)
 and not exists(select from reservations r where r.assigned_unit_id=u.id and r.status in ('hold','confirmed','blocked') and r.stay_range && daterange($2,$3))
 order by (select count(*) from reservations r where r.assigned_unit_id=u.id and r.status in ('hold','confirmed','blocked')
 and (upper(r.stay_range)=$2 or lower(r.stay_range)=$3)) desc,u.unit_number,u.id`,
    [b.type, b.start, b.end, b.unit ?? null],
  )
  for (const room of candidates) {
    await tx.rows('savepoint assignment')
    try {
      const values = [
        room.property_id,
        b.type,
        room.id,
        b.channel,
        b.external,
        b.status,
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
      ]
      const { id } = b.existing
        ? await tx.one<{ id: string }>(
            `update reservations set property_id=$1,unit_type_id=$2,assigned_unit_id=$3,channel_code=$4,external_reservation_id=$5,status=$6,stay_range=daterange($7,$8),guest_first_name=$9,total_amount=$10,currency=$11,guest_email=$12,guest_phone=$13,adults=$14,children=$15,raw_ota_payload=$16,rate_plan_id=$17,updated_at=now() where id=$18 returning id`,
            [...values, b.existing],
          )
        : await tx.one<{ id: string }>(
            `insert into reservations(property_id,unit_type_id,assigned_unit_id,channel_code,external_reservation_id,status,stay_range,guest_first_name,total_amount,currency,guest_email,guest_phone,adults,children,raw_ota_payload,rate_plan_id)
 values($1,$2,$3,$4,$5,$6,daterange($7,$8),$9,$10,$11,$12,$13,$14,$15,$16,$17) returning id`,
            values,
          )
      await tx.rows('release savepoint assignment')
      await enqueue(tx, b.type, b.start, b.end, b.status)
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
export async function prices(
  tx: Tx,
  type: string,
  plan: string,
  start: string,
  end: string,
  rule: Rule = { markupPercentage: 0, fixedFeeAddition: 0, currencyRounding: 'two_decimals' },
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
