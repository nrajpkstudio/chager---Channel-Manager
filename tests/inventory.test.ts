import { expect, it } from 'vitest'
import { fixture } from './fixture'
import { link, receive, saved, stay } from './channel'
import { tenant } from '../packages/db'
import {
  assign,
  availability,
  currencyDigits,
  quote,
  sellable,
  stayAvailability,
  taxBreakdown,
} from '../packages/ari-engine'
import { mutate } from '../apps/api/operations'
import { expireHolds } from '../apps/worker/lifecycle'

const act = (org: string, role: string, command: object) =>
  tenant(org, (tx) => mutate(tx, 'tester', role, command))
/** Two doors, each free on a different night: one free room per night but no room for both nights. */
async function fragmented() {
  const f = await fixture(2)
  await tenant(f.org, async (tx) => {
    const base = {
      type: f.type,
      guest: 'Jo',
      channel: 'Direct',
      amount: 1,
      status: 'confirmed' as const,
    }
    await assign(tx, { ...base, unit: f.rooms[0], start: '2031-01-01', end: '2031-01-02' })
    await assign(tx, { ...base, unit: f.rooms[1], start: '2031-01-02', end: '2031-01-03' })
  })
  return f
}
it('P35 a stay is available only when one door is free for all of it', async () => {
  const f = await fragmented()
  try {
    await tenant(f.org, async (tx) => {
      const nights = await availability(tx, f.type, '2031-01-01', '2031-01-03')
      expect(nights.map((n) => n.available)).toEqual([1, 1])
      expect(await stayAvailability(tx, f.type, '2031-01-01', '2031-01-03')).toBe(0)
      expect(await stayAvailability(tx, f.type, '2031-01-01', '2031-01-03', { roomMoves: true })).toBe(1)
      expect(await stayAvailability(tx, f.type, '2031-01-01', '2031-01-02')).toBe(1)
      // A channel sees nightly counts, so the longest single-door stay is published with them.
      expect(
        (await sellable(tx, f.type, '2030-12-31', '2031-01-03')).map((n) => [n.available, n.longest]),
      ).toEqual([
        [2, 2],
        [1, 1],
        [1, undefined],
      ])
      const q = await quote(tx, { type: f.type, plan: f.plan, start: '2031-01-01', end: '2031-01-03' })
      expect(q.problems).toContain('occupied')
    })
  } finally {
    await f.cleanup()
  }
})
it('P36 keeps a confirmed channel booking that no room can take, closes sales and alerts staff', async () => {
  const f = await fragmented()
  try {
    await link(f)
    await receive(f.org, [stay('late', '2031-01-01', '2031-01-03', { totalAmount: 512 })])
    expect(await saved(f.org, 'late')).toMatchObject({
      status: 'overbooked',
      unit: null,
      start: '2031-01-01',
      end: '2031-01-03',
      amount: 512,
    })
    await tenant(f.org, async (tx) => {
      const nights = await availability(tx, f.type, '2031-01-01', '2031-01-04')
      expect(nights.map((n) => n.available)).toEqual([0, 0, 2])
      expect(
        await tx.rows('select severity,kind from staff_alerts where acknowledged_at is null'),
      ).toEqual([{ severity: 'high', kind: 'overbooked' }])
      expect(
        await tx.rows("select start_date,end_date from ari_outbox where reason='overbooked'"),
      ).toEqual([{ start_date: '2031-01-01', end_date: '2031-01-02' }])
    })
    const { id } = await saved(f.org, 'late')
    await expect(
      act(f.org, 'front_desk', { action: 'move', id, unit: f.rooms[0] }),
    ).rejects.toMatchObject({
      statusCode: 409,
    })
    const blocker = await tenant(f.org, (tx) =>
      tx.one<{ id: string }>('select id from reservations where assigned_unit_id=$1', [f.rooms[0]]),
    )
    await act(f.org, 'front_desk', { action: 'cancel', id: blocker.id })
    await act(f.org, 'front_desk', { action: 'move', id, unit: f.rooms[0] })
    expect(await saved(f.org, 'late')).toMatchObject({ status: 'confirmed', unit: f.rooms[0] })
    expect(
      await tenant(f.org, (tx) => tx.rows('select id from staff_alerts where acknowledged_at is null')),
    ).toEqual([])
  } finally {
    await f.cleanup()
  }
})
it('P37 booking, extending and moving share one set of rules', async () => {
  const f = await fixture(2)
  const [a, b] = f.rooms
  const refuse = (command: object, role = 'front_desk') =>
    expect(act(f.org, role, command), JSON.stringify(command)).rejects.toMatchObject({ statusCode: 409 })
  const rate = (start: string, more: object) =>
    tenant(f.org, (tx) => {
      const fields = Object.entries(more)
      return tx.rows(
        `insert into daily_rate_overrides(rate_plan_id,stay_date,${fields.map(([k]) => k)}) values($1,$2,${fields.map((_, i) => '$' + (i + 3))})`,
        [f.plan, start, ...fields.map(([, v]) => v)],
      )
    })
  const book = (start: string, end: string, more: object = {}) => ({
    action: 'book',
    unit: a,
    guest: 'Ada',
    start,
    end,
    ...more,
  })
  try {
    await rate('2031-04-01', { closed_to_arrival: true })
    await rate('2031-04-05', { closed_to_departure: true })
    await rate('2031-04-10', { stop_sell: true })
    await rate('2031-04-20', { min_stay: 3, max_stay: 4 })
    await refuse(book('2031-04-01', '2031-04-03'))
    await refuse(book('2031-04-03', '2031-04-05'))
    await refuse(book('2031-04-09', '2031-04-11'))
    await refuse(book('2031-04-20', '2031-04-22'))
    await refuse(book('2031-04-20', '2031-04-25'))
    await refuse(book('2031-06-01', '2031-06-02', { adults: 3 }))
    await refuse(book('2020-01-01', '2020-01-02'))
    // A manager can break a rate rule on purpose; the front desk cannot, and nobody can break occupancy.
    await refuse(book('2031-04-01', '2031-04-03', { override: true }))
    await act(f.org, 'admin', book('2031-04-01', '2031-04-03', { override: true }))
    await refuse(book('2031-04-02', '2031-04-04', { override: true }), 'admin')
    await act(f.org, 'front_desk', book('2031-04-03', '2031-04-04'))
    const { id } = await tenant(f.org, (tx) =>
      tx.one<{ id: string }>("select id from reservations where lower(stay_range)='2031-04-03'"),
    )
    await refuse({ action: 'extend', id, end: '2031-04-05' })
    await refuse({ action: 'extend', id, end: '2031-04-12' })
    await act(f.org, 'front_desk', { action: 'extend', id, end: '2031-04-06' })
    await tenant(f.org, (tx) => tx.rows("update units set status='maintenance' where id=$1", [b]))
    await refuse({ action: 'move', id, unit: b })
    await tenant(f.org, (tx) => tx.rows("update units set status='active' where id=$1", [b]))
    await act(f.org, 'front_desk', { action: 'block', unit: b, start: '2031-04-05', end: '2031-04-06' })
    await refuse({ action: 'move', id, unit: b })
    await tenant(f.org, (tx) =>
      tx.rows("update reservations set status='cancelled' where status='blocked'"),
    )
    await act(f.org, 'front_desk', { action: 'move', id, unit: b })
    const moved = await tenant(f.org, (tx) =>
      tx.one('select assigned_unit_id unit,total_amount from reservations where id=$1', [id]),
    )
    // Three nights at 150: extending charged only the added nights.
    expect(moved).toEqual({ unit: b, total_amount: '450.00' })
  } finally {
    await f.cleanup()
  }
})
it('P38 holds expire, release their nights and can be confirmed in time', async () => {
  const f = await fixture()
  try {
    const hold = { action: 'book', unit: f.rooms[0], guest: 'Ada', hold: 30 }
    await act(f.org, 'front_desk', { ...hold, start: '2031-07-01', end: '2031-07-03' })
    await act(f.org, 'front_desk', { ...hold, start: '2031-08-01', end: '2031-08-03' })
    const ids = await tenant(f.org, (tx) =>
      tx.rows<{ id: string }>('select id from reservations order by stay_range'),
    )
    expect(await expireHolds(f.org)).toBe(0)
    await act(f.org, 'front_desk', { action: 'confirm', id: ids[1].id })
    await tenant(f.org, (tx) =>
      tx.rows("update reservations set hold_expires_at=now()-interval '1 minute' where status='hold'"),
    )
    await expect(act(f.org, 'front_desk', { action: 'confirm', id: ids[0].id })).rejects.toMatchObject({
      statusCode: 409,
    })
    expect(await expireHolds(f.org)).toBe(1)
    await tenant(f.org, async (tx) => {
      expect(await tx.rows('select status from reservations order by stay_range')).toEqual([
        { status: 'cancelled' },
        { status: 'confirmed' },
      ])
      expect(await stayAvailability(tx, f.type, '2031-07-01', '2031-07-03')).toBe(1)
      expect(await tx.rows("select start_date from ari_outbox where reason='hold_expired'")).toEqual([
        { start_date: '2031-07-01' },
      ])
    })
  } finally {
    await f.cleanup()
  }
})
it('P38 a no-show is only possible from arrival day and frees the remaining nights', async () => {
  const f = await fixture()
  try {
    const { today } = await tenant(f.org, (tx) =>
      tx.one<{ today: string }>("select local_today('UTC') today"),
    )
    const next = (n: number) => new Date(Date.parse(today) + n * 86400000).toISOString().slice(0, 10)
    await act(f.org, 'front_desk', {
      action: 'book',
      unit: f.rooms[0],
      guest: 'A',
      start: today,
      end: next(3),
    })
    await act(f.org, 'front_desk', {
      action: 'book',
      unit: f.rooms[0],
      guest: 'B',
      start: next(5),
      end: next(6),
    })
    const [now, later] = await tenant(f.org, (tx) =>
      tx.rows<{ id: string }>('select id from reservations order by stay_range'),
    )
    await expect(act(f.org, 'front_desk', { action: 'no_show', id: later.id })).rejects.toMatchObject({
      statusCode: 409,
    })
    await act(f.org, 'front_desk', { action: 'no_show', id: now.id })
    await tenant(f.org, async (tx) => {
      expect(await stayAvailability(tx, f.type, today, next(3))).toBe(1)
      expect(await tx.rows("select id from ari_outbox where reason='no_show'")).toHaveLength(1)
    })
  } finally {
    await f.cleanup()
  }
})
it('P39 dates follow the property clock, not the server or the organization', async () => {
  const f = await fixture()
  try {
    // These two zones are never on the same calendar day.
    for (const zone of ['Pacific/Kiritimati', 'Pacific/Pago_Pago']) {
      await act(f.org, 'owner', { action: 'property_settings', id: f.property, timezone: zone })
      const local = new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(new Date())
      const past = new Date(Date.parse(local) - 86400000).toISOString().slice(0, 10)
      const q = (start: string) =>
        tenant(f.org, (tx) =>
          quote(tx, {
            type: f.type,
            plan: f.plan,
            start,
            end: new Date(Date.parse(start) + 86400000).toISOString().slice(0, 10),
          }),
        )
      expect((await q(local)).problems, zone).toEqual([])
      expect((await q(past)).problems, zone).toEqual(['past'])
      await act(f.org, 'owner', { action: 'sync' })
      expect(
        await tenant(f.org, (tx) =>
          tx.one('select start_date from ari_outbox order by created_at desc limit 1'),
        ),
      ).toEqual({ start_date: local })
    }
    await expect(
      act(f.org, 'owner', { action: 'property_settings', id: f.property, timezone: 'Mars/Olympus' }),
    ).rejects.toThrow()
  } finally {
    await f.cleanup()
  }
})
it('F02 P39 taxes are per property and rounded once, half up, in the currency’s own precision', async () => {
  expect(taxBreakdown(0.1 + 0.2, 0, 0, 1).total).toBe(0.3)
  expect(taxBreakdown(10.05, 10, 0, 1)).toEqual({ tax: 1.01, tourism: 0, total: 11.06 })
  expect(taxBreakdown(10005, 10, 150, 2, 0)).toEqual({ tax: 1001, tourism: 300, total: 11306 })
  expect([currencyDigits('USD'), currencyDigits('JPY')]).toEqual([2, 0])
  const f = await fixture()
  try {
    await act(f.org, 'owner', { action: 'tax', tax: 10, fee: 2 })
    const total = async () => {
      const q = await tenant(f.org, (tx) =>
        quote(tx, { type: f.type, plan: f.plan, start: '2031-01-01', end: '2031-01-03' }),
      )
      return [q.subtotal, q.tax, q.tourism, q.total]
    }
    expect(await total()).toEqual([300, 30, 4, 334])
    await act(f.org, 'owner', { action: 'property_settings', id: f.property, tax: 7.25, fee: 0 })
    expect(await total()).toEqual([300, 21.75, 0, 321.75])
    await act(f.org, 'owner', { action: 'property_settings', id: f.property, tax: null, fee: null })
    expect(await total()).toEqual([300, 30, 4, 334])
    await tenant(f.org, async (tx) => {
      await tx.rows("update organizations set default_currency='JPY'")
      await tx.rows('update rate_plans set base_price=10000.50')
    })
    expect(await total()).toEqual([20002, 2000, 4, 22006])
  } finally {
    await f.cleanup()
  }
})
