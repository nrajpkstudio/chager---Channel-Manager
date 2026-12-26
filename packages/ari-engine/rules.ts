import * as library from 'rrule'
import type { Tx } from '../db'
import { alert } from '../audit'
import { assign, enqueue, localToday, shift } from './index'
// Published as CommonJS, so Node exposes it on the default export and bundlers by name.
const { RRule } = 'default' in library ? (library.default as typeof library) : library
const horizon = 540
type Rule = {
  id: string
  kind: 'season' | 'maintenance'
  name: string
  rrule: string
  start: string
  nights: number
  unit: string | null
  type: string
  plan: string
  price: string | null
  min: number
  until: string | null
}
const invalid = (message: string) => Object.assign(Error(message), { statusCode: 400 })
const utc = (day: string) => new Date(day + 'T00:00:00Z')
/** First nights of each occurrence in [from, to). Daily or slower only, so a rule cannot explode. */
export function occurrences(rule: { rrule: string; start: string }, from: string, to: string) {
  if (/DTSTART|TZID|\n/i.test(rule.rrule)) throw invalid('Set the start date separately from the rule')
  let options
  try {
    options = RRule.parseString(rule.rrule.replace(/^RRULE:/i, ''))
  } catch {
    throw invalid('This repeat rule is not valid')
  }
  if (
    options.freq === undefined ||
    options.freq > RRule.DAILY ||
    options.byhour ||
    options.byminute ||
    options.bysecond
  )
    throw invalid('Rules repeat daily, weekly, monthly or yearly')
  return new RRule({ ...options, dtstart: utc(rule.start) })
    .between(utc(from), new Date(utc(to).getTime() - 1), true)
    .map((d) => d.toISOString().slice(0, 10))
}
const select = `select r.id,r.kind,r.name,r.rrule,r.start_date start,r.nights,r.unit_id unit,coalesce(p.unit_type_id,u.unit_type_id) type,r.rate_plan_id plan,r.price,r.min_stay min,r.materialized_until until
  from recurring_rules r left join rate_plans p on p.id=r.rate_plan_id left join units u on u.id=r.unit_id where r.active`
/**
 * Turns a rule into ordinary overrides and blocks. Manual prices and restrictions always win, an earlier rule keeps its nights,
 * and days already written are never revisited, so staff edits survive.
 */
async function materialize(tx: Tx, r: Rule) {
  const today = await localToday(tx, r.type)
  const from = r.until && r.until > today ? r.until : today,
    to = shift(today, horizon)
  if (from >= to) return
  // An occurrence that began before the window can still reach into it.
  const starts = occurrences(r, shift(from, r.until ? 0 : 1 - r.nights), to)
  for (const first of starts) {
    const start = first < today ? today : first,
      end = shift(first, r.nights)
    if (r.kind === 'season') {
      const written = await tx.rows(
        `insert into daily_rate_overrides(rate_plan_id,stay_date,price,min_stay,rule_id) select $1,d,$4,$5,$6 from generate_series($2::date,$3::date-1,interval '1 day') d
         on conflict(rate_plan_id,stay_date) do update set price=excluded.price,rule_id=excluded.rule_id,
           min_stay=case when daily_rate_overrides.min_stay>1 then daily_rate_overrides.min_stay else least(excluded.min_stay,daily_rate_overrides.max_stay) end
         where daily_rate_overrides.price is null returning stay_date`,
        [r.plan, start, end, r.price, r.min, r.id],
      )
      if (written.length) await enqueue(tx, r.type, start, end, 'season_rule')
      continue
    }
    const block = await assign(tx, {
      type: r.type,
      unit: r.unit ?? undefined,
      start,
      end,
      guest: r.name,
      amount: 0,
      channel: 'Direct',
      status: 'blocked',
    })
    if (block) await tx.rows('update reservations set rule_id=$2 where id=$1', [block.id, r.id])
    else
      await alert(
        tx,
        'normal',
        'maintenance_conflict',
        r.id + ':' + start,
        `${r.name} on ${start} overlaps a stay. Pick another day for it.`,
      )
  }
  await tx.rows('update recurring_rules set materialized_until=$2 where id=$1', [r.id, to])
}
export async function addRule(
  tx: Tx,
  a: {
    kind: 'season' | 'maintenance'
    name: string
    rrule: string
    start: string
    nights: number
    unit: string
    plan: string
    price?: number
    min?: number
  },
) {
  if (a.kind === 'season' && a.price === undefined) throw invalid('A season needs a price')
  occurrences(a, a.start, shift(a.start, 1))
  const { id } = await tx.one<{ id: string }>(
    `insert into recurring_rules(kind,name,rrule,start_date,nights,unit_id,rate_plan_id,price,min_stay) values($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id`,
    [
      a.kind,
      a.name,
      a.rrule,
      a.start,
      a.nights,
      a.kind === 'maintenance' ? a.unit : null,
      a.kind === 'season' ? a.plan : null,
      a.price,
      a.min ?? 1,
    ],
  )
  await materialize(tx, await tx.one<Rule>(select + ' and r.id=$1', [id]))
  return id
}
/** Stops a rule and removes what it wrote from today on. Nights staff have since edited by hand stay. */
export async function removeRule(tx: Tx, id: string) {
  const r = await tx.one<Rule>(select + ' and r.id=$1', [id])
  const today = await localToday(tx, r.type)
  await tx.rows('update recurring_rules set active=false where id=$1', [id])
  // A night that staff closed or limited keeps that, and only loses the season's price.
  const nights = await tx.rows<{ day: string }>(
    `with kept as (update daily_rate_overrides set price=null,rule_id=null,min_stay=case when min_stay=$3 then 1 else min_stay end,updated_at=now()
       where rule_id=$1 and stay_date>=$2 and (stop_sell or closed_to_arrival or closed_to_departure or max_stay<365 or min_stay<>$3) returning stay_date),
     gone as (delete from daily_rate_overrides where rule_id=$1 and stay_date>=$2
       and not (stop_sell or closed_to_arrival or closed_to_departure or max_stay<365 or min_stay<>$3) returning stay_date)
     select stay_date as day from kept union all select stay_date from gone`,
    [id, today, r.min],
  )
  const blocks = await tx.rows<{ start: string; end: string }>(
    `update reservations set status='cancelled',updated_at=now() where rule_id=$1 and status='blocked' and lower(stay_range)>=$2 returning lower(stay_range) start,upper(stay_range) "end"`,
    [id, today],
  )
  const starts = [...nights.map((n) => n.day), ...blocks.map((b) => b.start)].sort(),
    ends = [...nights.map((n) => shift(n.day, 1)), ...blocks.map((b) => b.end)].sort()
  if (starts.length) await enqueue(tx, r.type, starts[0], ends[ends.length - 1], 'rule_removed')
}
/** Keeps every active rule written out to the horizon. */
export async function extendRules(tx: Tx) {
  const rules = await tx.rows<Rule>(select + ' order by r.created_at for update of r')
  for (const r of rules) await materialize(tx, r)
  return rules.length
}
