import { gzipSync } from 'node:zlib'
import { expect, it } from 'vitest'
import { fixture } from './fixture'
import { client } from './client'
import { migrateAdmin, tenant } from '../packages/db'
import { sellable, shift } from '../packages/ari-engine'

/** The target portfolio: 500 doors, a year of nightly prices and a mostly full calendar. */
async function portfolio() {
  const f = await fixture()
  await tenant(f.org, async (tx) => {
    // Loading a whole portfolio at once is setup, not something a request does.
    await tx.rows("set local statement_timeout='60s'")
    const types = await tx.rows<{ id: string }>(
      `insert into unit_types(property_id,name,max_occupancy) select $1,'Type '||n,4 from generate_series(1,99) n returning id`,
      [f.property],
    )
    const ids = [f.type, ...types.map((t) => t.id)]
    await tx.rows(
      `insert into units(unit_type_id,unit_number) select t,row_number() over()+1 from unnest($1::uuid[]) t,generate_series(1,5) n offset 1`,
      [ids],
    )
    await tx.rows(
      "insert into rate_plans(unit_type_id,name,is_default,base_price) select t,'Flexible',true,100 from unnest($1::uuid[]) t",
      [types.map((t) => t.id)],
    )
    await tx.rows(
      'insert into daily_rate_overrides(rate_plan_id,stay_date,price,min_stay) select p.id,current_date+d,100+d%50,1 from rate_plans p,generate_series(0,364) d',
    )
    await tx.rows(
      `insert into reservations(property_id,unit_type_id,assigned_unit_id,guest_first_name,status,stay_range,channel_code,total_amount,currency)
       select t.property_id,t.id,u.id,'Guest '||w,'confirmed',daterange(current_date+w*7,current_date+w*7+5),'Direct',500,'USD'
       from units u join unit_types t on t.id=u.unit_type_id,generate_series(0,51) w`,
    )
  })
  await migrateAdmin((tx) => tx.rows('analyze'))
  return f
}
const middle = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)]
async function timed(count: number, action: () => Promise<unknown>) {
  const times: number[] = []
  for (let i = 0; i < count; i++) {
    const start = performance.now()
    await action()
    times.push(performance.now() - start)
  }
  return middle(times)
}
it('L07 L08 serves 500 doors over 365 days within budget, and live checks stay cheap', async () => {
  const f = await portfolio(),
    c = await client(f.org, { owner: 'owner' })
  try {
    const res = await c.get('owner', '/workspace')
    expect(res.statusCode).toBe(200)
    const data = res.json()
    expect([data.units.length, data.bookings.length, data.rates.length]).toEqual([500, 26000, 36500])
    const { pulse } = await import('../apps/api/snapshot')
    const load = await timed(5, () => c.get('owner', '/workspace'))
    const beat = await timed(20, () => tenant(f.org, (tx) => pulse(tx, 'owner', 'owner')))
    const search = await timed(20, () =>
      tenant(f.org, (tx) => sellable(tx, f.type, data.org.today, shift(data.org.today, 365))),
    )
    // Loose ceilings for shared CI machines. PRODUCTION_READINESS.md has the measured numbers.
    expect(load).toBeLessThan(3000)
    expect(beat).toBeLessThan(250)
    expect(search).toBeLessThan(2000)
    // The browser receives this compressed. Uncompressed it is about twelve megabytes.
    expect(gzipSync(res.body).length).toBeLessThan(2000000)
  } finally {
    await c.close()
    await f.cleanup()
  }
}, 60000)
