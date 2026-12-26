import { it, expect } from 'vitest'
import {
  resolveChannelPrice,
  assign,
  availability,
  shift,
  taxBreakdown,
  type RatePlanNode,
} from '../packages/ari-engine'
import { tenant } from '../packages/db'
import { fixture } from './fixture'
const day = '2030-01-01',
  rule = { markupPercentage: 15, fixedFeeAddition: 2.35, currencyRounding: 'two_decimals' as const }
const graph = new Map<string, RatePlanNode>([
  ['a', { id: 'a', parentRatePlanId: null, derivationType: null, derivationValue: null }],
  ['b', { id: 'b', parentRatePlanId: 'a', derivationType: 'percentage', derivationValue: -10 }],
  ['c', { id: 'c', parentRatePlanId: 'b', derivationType: 'fixed_amount', derivationValue: 5 }],
])
it('derives in dependency order, applies overrides then channel markup', () => {
  const rates = new Map([['a:' + day, 100]])
  expect(resolveChannelPrice(day, 'c', graph, rates, rule)).toBe(111.6)
  rates.set('b:' + day, 70)
  expect(resolveChannelPrice(day, 'c', graph, rates, rule)).toBe(88.6)
  expect(
    resolveChannelPrice(day, 'c', graph, rates, { ...rule, currencyRounding: 'nearest_integer' }),
  ).toBe(89)
  expect(
    resolveChannelPrice(day, 'a', graph, new Map([['a:' + day, 1.005]]), {
      ...rule,
      markupPercentage: 0,
      fixedFeeAddition: 0,
    }),
  ).toBe(1.01)
  expect(taxBreakdown(100, 5, 3, 2)).toEqual({ tax: 5, tourism: 6, total: 111 })
})
it('rejects cycles, missing roots and missing prices', () => {
  const cycle = new Map(graph)
  cycle.set('a', { ...graph.get('a')!, parentRatePlanId: 'c' })
  expect(() => resolveChannelPrice(day, 'b', cycle, new Map(), rule)).toThrow(/Circular/)
  expect(() => resolveChannelPrice(day, 'x', graph, new Map(), rule)).toThrow(/Missing plan/)
  expect(() => resolveChannelPrice(day, 'b', graph, new Map(), rule)).toThrow(/Missing base/)
})
it('packs adjacent stays and excludes blocked units with half-open checkout', async () => {
  const f = await fixture(2)
  try {
    await tenant(f.org, async (tx) => {
      const b = {
        type: f.type,
        start: day,
        end: '2030-01-03',
        guest: 'Jo',
        channel: 'direct',
        amount: 150,
        status: 'confirmed' as const,
      }
      await assign(tx, { ...b, unit: f.rooms[1] })
      const adjacent = await assign(tx, { ...b, start: b.end, end: '2030-01-04' })
      expect(adjacent?.unit).toBe(f.rooms[1])
      await assign(tx, { ...b, status: 'blocked' })
      expect(await assign(tx, b)).toBeNull()
      expect((await availability(tx, f.type, day, '2030-01-05')).map((x) => x.available)).toEqual([
        0, 0, 1, 2,
      ])
    })
  } finally {
    await f.cleanup()
  }
})
it('retries the next unit when concurrent assignments race', async () => {
  const f = await fixture(2)
  try {
    const results = await Promise.all(
      [1, 2, 3].map(() =>
        tenant(f.org, (tx) =>
          assign(tx, {
            type: f.type,
            start: day,
            end: '2030-01-03',
            guest: 'Joe',
            amount: 50,
            channel: 'direct',
            status: 'confirmed',
          }),
        ),
      ),
    )
    expect(new Set(results.map((x) => x?.unit))).toEqual(new Set([...f.rooms, undefined]))
  } finally {
    await f.cleanup()
  }
})
it('never deadlocks when many bookings for one room type arrive together', async () => {
  const f = await fixture(4)
  try {
    for (let round = 0; round < 25; round++) {
      const results = await Promise.all(
        Array.from({ length: 8 }, () =>
          tenant(f.org, (tx) =>
            assign(tx, {
              type: f.type,
              start: shift(day, round * 5),
              end: shift(day, round * 5 + 4),
              guest: 'Joe',
              amount: 50,
              channel: 'direct',
              status: 'confirmed',
            }),
          ),
        ),
      )
      expect(results.filter(Boolean)).toHaveLength(4)
    }
  } finally {
    await f.cleanup()
  }
}, 20000)
