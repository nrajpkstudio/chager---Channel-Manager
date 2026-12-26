import { afterEach, expect, it, vi } from 'vitest'
import Stripe from 'stripe'
import { randomBytes, randomUUID } from 'node:crypto'
import { client } from './client'
import { fixture } from './fixture'
import { link, receive, saved, stay } from './channel'
import { tenant } from '../packages/db'
import { mutate } from '../apps/api/operations'
import { requestPayment } from '../apps/api/payments'
import { stripeDigits, toMinor } from '../apps/api/stripe'

afterEach(() => vi.unstubAllEnvs())
/** A tenant with a paying customer and a way to deliver events signed the way Stripe signs them. */
async function shop() {
  const f = await fixture(),
    c = await client(f.org, { boss: 'owner', desk: 'front_desk' })
  const secret = 'whsec_' + randomBytes(24).toString('hex')
  vi.stubEnv('STRIPE_WEBHOOK_SECRET', secret)
  vi.stubEnv('ORG_IDS', f.org)
  await tenant(f.org, (tx) => tx.rows("update organizations set stripe_customer_id='cus_1'"))
  let clock = 1000
  const send = (
    type: string,
    object: object,
    more: { id?: string; created?: number; key?: string } = {},
  ) => {
    const payload = JSON.stringify({
      id: more.id ?? 'evt_' + randomUUID(),
      object: 'event',
      type,
      created: more.created ?? clock++,
      data: { object },
    })
    return c.app.inject({
      method: 'POST',
      url: '/hooks/stripe',
      payload,
      headers: {
        'content-type': 'application/json',
        'stripe-signature': Stripe.webhooks.generateTestHeaderString({
          payload,
          secret: more.key ?? secret,
        }),
      },
    })
  }
  return {
    ...f,
    ...c,
    send,
    done: async () => {
      await c.close()
      await f.cleanup()
    },
  }
}
const plan = (status: string, more: object = {}) => ({
  id: 'sub_1',
  object: 'subscription',
  customer: 'cus_1',
  status,
  metadata: {},
  items: { data: [{ quantity: 3, price: { recurring: { usage_type: 'licensed' } } }] },
  ...more,
})
it('L02 applies signed subscription changes in order and enforces suspension and seats', async () => {
  const s = await shop()
  const billing = () =>
    tenant(s.org, (tx) => tx.one('select billing_status status,seat_limit seats from organizations'))
  const add = () =>
    s.post('boss', '/change', {
      action: 'unit_add',
      type: s.type,
      units: ['U' + randomUUID().slice(0, 6)],
    })
  try {
    const event = plan('active')
    expect(
      (await s.send('customer.subscription.updated', event, { key: 'whsec_forged' })).statusCode,
    ).toBe(401)
    expect(
      (await s.send('customer.subscription.updated', event, { id: 'evt_1', created: 500 })).json(),
    ).toEqual({
      received: true,
      applied: true,
    })
    expect(await billing()).toEqual({ status: 'active', seats: 3 })
    // The same event again changes nothing, and neither does one created earlier but delivered later.
    await s.send('customer.subscription.updated', plan('past_due'), { created: 600 })
    expect(
      (await s.send('customer.subscription.updated', event, { id: 'evt_1', created: 500 })).json(),
    ).toMatchObject({
      applied: false,
    })
    await s.send('customer.subscription.updated', plan('active'), { created: 550 })
    expect(await billing()).toEqual({ status: 'past_due', seats: 3 })
    expect((await add()).statusCode).toBe(200)
    // Two members plus one invitation fill three seats.
    const invite = (user: string) => s.post('boss', '/team/invite', { user, role: 'front_desk' })
    expect((await invite('third')).statusCode).toBe(200)
    expect((await invite('fourth')).statusCode).toBe(402)
    await s.send('customer.subscription.deleted', plan('active'), { created: 700 })
    expect(await billing()).toMatchObject({ status: 'canceled' })
    expect((await add()).statusCode).toBe(402)
    // Guests already booked still have to be looked after.
    const book = {
      action: 'book',
      unit: s.rooms[0],
      guest: 'Ada',
      start: '2031-01-01',
      end: '2031-01-02',
    }
    expect((await s.post('desk', '/change', book)).statusCode).toBe(200)
    await s.send('customer.subscription.updated', plan('active'), { created: 800 })
    expect((await add()).statusCode).toBe(200)
    expect(
      (
        await s.send('customer.subscription.updated', plan('canceled', { customer: 'cus_other' }))
      ).json(),
    ).toEqual({
      received: true,
    })
    expect(await billing()).toMatchObject({ status: 'active' })
  } finally {
    await s.done()
  }
})
it('F01 records guest payments, partial balances, refunds and disputes exactly once', async () => {
  const s = await shop()
  try {
    await link(s)
    await receive(s.org, [stay('p1', '2031-01-01', '2031-01-03', { totalAmount: 400 })])
    const { id } = await saved(s.org, 'p1')
    const paid = () =>
      tenant(s.org, (tx) => tx.one('select amount_paid::float paid from reservations where id=$1', [id]))
    const session = (key: string, amount: number, more: object = {}) => ({
      id: 'cs_' + key,
      object: 'checkout.session',
      currency: 'usd',
      amount_total: amount,
      payment_status: 'paid',
      payment_intent: 'pi_' + key,
      metadata: { reservation: id, organization: s.org },
      ...more,
    })
    const refund = (amount: number) => ({
      id: 'ch_1',
      object: 'charge',
      currency: 'usd',
      payment_intent: 'pi_a',
      amount_refunded: amount,
      metadata: { reservation: id, organization: s.org },
    })
    // A refund that overtakes its payment is refused, so Stripe sends it again.
    expect((await s.send('charge.refunded', refund(1000), { id: 'evt_early' })).statusCode).toBe(409)
    await s.send('checkout.session.completed', session('a', 15000, { payment_status: 'unpaid' }))
    expect(await paid()).toEqual({ paid: 0 })
    await s.send('checkout.session.async_payment_succeeded', session('a', 15000), { id: 'evt_pay' })
    await s.send('checkout.session.async_payment_succeeded', session('a', 15000), { id: 'evt_pay' })
    // The same session under a new event ID is still one payment.
    await s.send('checkout.session.completed', session('a', 15000))
    expect(await paid()).toEqual({ paid: 150 })
    await s.send('charge.refunded', refund(5000), { id: 'evt_early' })
    await s.send('charge.refunded', refund(3000))
    expect(await paid()).toEqual({ paid: 100 })
    await s.send('checkout.session.completed', session('b', 40000))
    expect(await paid()).toEqual({ paid: 500 })
    await s.send('charge.dispute.created', { ...refund(0), id: 'dp_1', payment_intent: 'pi_b' })
    expect(
      await tenant(s.org, (tx) => tx.rows('select kind,severity from staff_alerts order by kind')),
    ).toEqual([
      { kind: 'payment_disputed', severity: 'high' },
      { kind: 'payment_review', severity: 'normal' },
    ])
    // Another tenant's reservation cannot be credited by naming it.
    const foreign = session('c', 100, { metadata: { reservation: id, organization: randomUUID() } })
    expect((await s.send('checkout.session.completed', foreign)).json()).toEqual({ received: true })
    expect(await paid()).toEqual({ paid: 500 })
    // No card or guest detail from Stripe is stored.
    expect(
      await tenant(s.org, (tx) =>
        tx.rows("select distinct payload from webhook_inbox where provider_code='stripe'"),
      ),
    ).toEqual([{ payload: {} }])
  } finally {
    await s.done()
  }
})
it('F01 asks for only the remaining balance and never talks to Stripe inside a transaction', async () => {
  const s = await shop()
  const { assertNoTransaction } = await import('../packages/db')
  type Request = Parameters<typeof requestPayment>[0]
  const from = (user: string) =>
    ({ headers: { authorization: 'Bearer ' + s.tokens[user] }, ip: '203.0.113.9' }) as unknown as Request
  const asked: unknown[] = []
  const checkout: Parameters<typeof requestPayment>[2] = async (due) => {
    assertNoTransaction()
    asked.push([due.balance, due.currency])
    return { id: 'cs_' + asked.length, url: 'https://checkout.example/' + asked.length }
  }
  try {
    await link(s)
    await receive(s.org, [stay('p1', '2031-01-01', '2031-01-03', { totalAmount: 400 })])
    const { id } = await saved(s.org, 'p1')
    await expect(requestPayment(from('desk'), id, checkout)).rejects.toMatchObject({ statusCode: 409 })
    await tenant(s.org, (tx) =>
      tx.rows(
        "insert into messages(reservation_id,thread_id,message_id,body,sender,status) values($1,'t','m','Hi','guest','unread')",
        [id],
      ),
    )
    await tenant(s.org, (tx) => tx.rows('update reservations set amount_paid=150.5'))
    await requestPayment(from('desk'), id, checkout)
    expect(asked).toEqual([['249.50', 'USD']])
    await tenant(s.org, async (tx) => {
      expect(await tx.rows('select amount,status from payments')).toEqual([
        { amount: '249.50', status: 'open' },
      ])
      expect(await tx.rows("select body,status from messages where sender='host'")).toEqual([
        { body: 'Secure payment link: https://checkout.example/1', status: 'queued' },
      ])
      await tx.rows('update reservations set amount_paid=400')
    })
    await expect(requestPayment(from('desk'), id, checkout)).rejects.toMatchObject({ statusCode: 409 })
  } finally {
    await s.done()
  }
  expect([
    stripeDigits('jpy'),
    stripeDigits('usd'),
    toMinor('10.10', 'USD'),
    toMinor(5000, 'JPY'),
  ]).toEqual([0, 2, 1010, 5000])
})
it('F06 writes recurring seasons and maintenance, respects manual prices and existing stays, and cleans up', async () => {
  const f = await fixture()
  const act = (command: object, role = 'owner') =>
    tenant(f.org, (tx) => mutate(tx, 'boss', role, command))
  const { extendRules, occurrences } = await import('../packages/ari-engine/rules')
  try {
    const { today } = await tenant(f.org, (tx) =>
      tx.one<{ today: string }>("select local_today('UTC') today"),
    )
    const next = (n: number) => new Date(Date.parse(today) + n * 86400000).toISOString().slice(0, 10)
    const nights = (more = '') =>
      tenant(f.org, (tx) =>
        tx.rows<{ day: string; price: string }>(
          `select stay_date as day,price from daily_rate_overrides where stay_date<$1 ${more} order by stay_date`,
          [next(21)],
        ),
      )
    const season = {
      action: 'rule_add',
      kind: 'season',
      name: 'Weekends',
      rrule: 'FREQ=WEEKLY',
      start: next(2),
      nights: 2,
      unit: f.rooms[0],
      price: 220,
    }
    await act(
      {
        action: 'rate',
        unit: f.rooms[0],
        start: next(3),
        end: next(4),
        price: 99,
        min: 1,
        cta: false,
        ctd: false,
        stop: false,
      },
      'revenue_manager',
    )
    await act(season, 'revenue_manager')
    expect(await nights()).toEqual(
      [2, 3, 9, 10, 16, 17].map((n) => ({ day: next(n), price: n === 3 ? '99.00' : '220.00' })),
    )
    // Running the horizon job again, even after staff clear a night, never rewrites it.
    await tenant(f.org, (tx) =>
      tx.rows('delete from daily_rate_overrides where stay_date=$1', [next(9)]),
    )
    await tenant(f.org, extendRules)
    expect(await nights()).toHaveLength(5)
    await act({ action: 'book', unit: f.rooms[0], guest: 'Ada', start: next(12), end: next(13) })
    await act({
      ...season,
      kind: 'maintenance',
      name: 'Boiler',
      rrule: 'FREQ=WEEKLY;COUNT=3',
      start: next(5),
      nights: 1,
    })
    const blocks = () =>
      tenant(f.org, (tx) =>
        tx.rows(
          "select lower(stay_range) start from reservations where status='blocked' order by stay_range",
        ),
      )
    // The middle visit would land on a guest, so staff are told instead.
    expect(await blocks()).toEqual([{ start: next(5) }, { start: next(19) }])
    const rules = await tenant(f.org, (tx) => {
      return tx.rows<{ id: string; kind: string }>(
        'select id,kind from recurring_rules order by created_at',
      )
    })
    expect(await tenant(f.org, (tx) => tx.rows('select kind from staff_alerts'))).toEqual([
      { kind: 'maintenance_conflict' },
    ])
    for (const r of rules) await act({ action: 'rule_remove', id: r.id })
    expect(await nights()).toEqual([{ day: next(3), price: '99.00' }])
    expect(await blocks()).toEqual([])
    for (const rrule of [
      'FREQ=HOURLY',
      'FREQ=DAILY;BYHOUR=1,2',
      'nonsense',
      'DTSTART:20200101\nRRULE:FREQ=DAILY',
    ])
      await expect(act({ ...season, rrule }), rrule).rejects.toMatchObject({ statusCode: 400 })
    await expect(act(season, 'front_desk')).rejects.toMatchObject({ statusCode: 403 })
  } finally {
    await f.cleanup()
  }
  expect(
    occurrences(
      { rrule: 'FREQ=YEARLY;BYMONTH=12;BYMONTHDAY=24', start: '2030-12-24' },
      '2031-01-01',
      '2033-01-01',
    ),
  ).toEqual(['2031-12-24', '2032-12-24'])
})
