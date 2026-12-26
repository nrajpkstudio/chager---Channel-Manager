import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { client } from './client'
import { fakeChannex } from './fake-channex'
import { fixture } from './fixture'
import { productionProblems } from '../packages/config'
import { tenant } from '../packages/db'
import { cache } from '../packages/cache'
import { hookToken } from '../packages/security'
import { shift } from '../packages/ari-engine'
import { exclusive, provision, refresh } from '../packages/adapters/provision'
import { mutate } from '../apps/api/operations'
import { claim, dispatch } from '../apps/worker/sync'
import { collect, processInbox, reconcile, sendMessages } from '../apps/worker/inbox'

let f: Awaited<ReturnType<typeof fixture>>, fake: Awaited<ReturnType<typeof fakeChannex>>
beforeEach(async () => {
  vi.stubEnv('CHANNEX_API_KEY', 'platform')
  vi.stubEnv('APP_ORIGIN', 'https://hotel.example')
  f = await fixture(8)
  fake = await fakeChannex()
  vi.stubEnv('CHANNEX_URL', fake.url)
  await tenant(f.org, (tx) =>
    tx.rows("update properties set email='desk@hotel.example',phone='1',postal_code='1',region='OR'"),
  )
})
afterEach(async () => {
  await fake.close()
  await f.cleanup()
  vi.unstubAllEnvs()
})
const act = (command: object, role = 'owner') => tenant(f.org, (tx) => mutate(tx, 'boss', role, command))
const rows = <T extends object = Record<string, unknown>>(sql: string, values: unknown[] = []) =>
  tenant(f.org, (tx) => tx.rows<T & Record<string, unknown>>(sql, values))
const today = async () => (await rows<{ day: string }>("select local_today('UTC') as day"))[0].day
/** Takes everything that is waiting, exactly as the worker's poll does, and sends it. */
async function flush(run = { last: false, attempt: 0 }) {
  const batches = await tenant(f.org, async (tx) => {
    await tx.rows("update ari_outbox set created_at=now()-interval '5 seconds' where status='pending'")
    const claimed = await claim(tx)
    for (const b of claimed)
      await tx.rows(
        "update ari_outbox set status='processing',processed_at=now(),job_id=$1 where id=any($2::uuid[])",
        [b.ids[0], b.ids],
      )
    return claimed
  })
  for (const b of batches) await dispatch(f.org, b, { channex: fake.channex }, run)
  return batches.length
}
/** The hotel from Channex's certification guide, connected and fully sent. */
async function hotel() {
  const units = ['A', 'B', 'C']
  await act({ action: 'plan_add', type: f.type, plan: 'Bed & Breakfast', price: 120 })
  await act({
    action: 'unit_type_add',
    property: f.property,
    room: 'Double',
    units,
    price: 100,
    max_occupancy: 2,
  })
  await provision(f.org, f.property, fake.channex)
  await flush()
  const sent = fake.sent.splice(0)
  const plans = await rows<{ id: string; type: string; room: string; plan: string; remote: string }>(
    `select p.id,t.id type,t.name room,p.name plan,m.external_rate_id remote from rate_plans p
     join unit_types t on t.id=p.unit_type_id left join channel_mappings m on m.rate_plan_id=p.id`,
  )
  const plan = (room: string, name: string) => plans.find((p) => p.room === room && p.plan === name)!
  return { sent, plan, property: fake.made.find((m) => m.path === '/properties')!.id }
}
const drain = async () => {
  while (await processInbox(f.org, { channex: fake.channex })) continue
}
async function deliver(event: string, property: string, payload: object) {
  const { buildApi } = await import('../apps/api/server')
  vi.stubEnv('ORG_IDS', f.org)
  const app = buildApi()
  try {
    const response = await app.inject({
      method: 'POST',
      url: `/hooks/${f.org}/channex?property=${f.property}`,
      headers: { 'content-type': 'application/json', 'x-channex-token': hookToken(f.org, 'channex') },
      payload: { event, property_id: property, payload, timestamp: new Date().toISOString() },
    })
    return response.json<{ accepted: boolean }>()
  } finally {
    await app.close()
  }
}

it('P20 sets up the property, rooms, rates and webhook once, and sends 500 days in two calls', async () => {
  const { sent, property } = await hotel()
  expect(fake.made.map((m) => m.path)).toEqual([
    '/properties',
    ...Array(2).fill('/room_types'),
    ...Array(3).fill('/rate_plans'),
    '/webhooks',
  ])
  expect(fake.made[0].body).toMatchObject({
    title: 'Harbor',
    currency: 'USD',
    timezone: 'UTC',
    property_type: 'hotel',
    country: 'US',
    email: 'desk@hotel.example',
  })
  expect(fake.made.find((m) => m.body.title === 'Deluxe')!.body).toMatchObject({
    property_id: property,
    count_of_rooms: 8,
    occ_adults: 2,
  })
  expect(fake.made.at(-1)!.body).toMatchObject({
    callback_url: `https://hotel.example/api/hooks/${f.org}/channex?property=${f.property}`,
    headers: { 'x-channex-token': hookToken(f.org, 'channex') },
    is_active: true,
    send_data: true,
  })
  const first = await today()
  expect(sent.map((s) => s.path)).toEqual(['/availability', '/restrictions'])
  expect(sent[0].values).toHaveLength(2)
  expect(sent[1].values).toHaveLength(3)
  for (const line of sent.flatMap((s) => s.values))
    expect([line.date_from, line.date_to]).toEqual([first, shift(first, 499)])
  expect(sent[0].values.map((v) => v.availability).sort()).toEqual([3, 8])
  // The reference the certification form asks for is on record.
  expect(
    (
      await rows(
        "select response_payload->'tasks' tasks from sync_audit_logs where direction='outbound_ari' order by path",
      )
    ).map((l) => l.tasks),
  ).toEqual(sent.map((s) => [s.task]))
  // Nothing changed, so nothing is asked again.
  const before = fake.asked.length
  await refresh(f.org, fake.channex)
  expect(fake.asked).toHaveLength(before)
  expect(await flush()).toBe(0)
})
it('P20 picks up where a broken setup stopped, and adds rooms and names later', async () => {
  fake.state.fail = { path: '/rate_plans', status: 500 }
  await expect(provision(f.org, f.property, fake.channex)).rejects.toMatchObject({ status: 500 })
  expect(await rows('select id from ari_outbox')).toEqual([])
  await provision(f.org, f.property, fake.channex)
  expect(fake.made.map((m) => m.path)).toEqual([
    '/properties',
    '/room_types',
    '/rate_plans',
    '/webhooks',
  ])
  await flush()
  fake.sent.length = 0
  await act({ action: 'plan_add', type: f.type, plan: 'Non-refundable', price: 90 })
  await act({ action: 'unit_type_update', id: f.type, room: 'Twin Room' })
  await refresh(f.org, fake.channex)
  expect(fake.changed).toMatchObject([{ body: { title: 'Twin Room' } }])
  await flush()
  expect(fake.sent.find((s) => s.path === '/restrictions')!.values).toMatchObject([{ rate: '90.00' }])
  await expect(
    act({ action: 'plan_add', type: f.type, plan: 'non-refundable', price: 1 }),
  ).rejects.toMatchObject({ statusCode: 409 })
})
it('P29 sends several prices for several rooms as one call and leaves the rest alone', async () => {
  const { plan } = await hotel()
  const twin = plan('Deluxe', 'Flexible'),
    double = plan('Double', 'Flexible'),
    breakfast = plan('Deluxe', 'Bed & Breakfast')
  const day = shift(await today(), 30)
  await act(
    {
      action: 'rates',
      lines: [
        { plan: twin.id, start: day, end: shift(day, 1), price: 333 },
        { plan: double.id, start: shift(day, 4), end: shift(day, 14), price: 312.66, min: 2 },
        { plan: breakfast.id, start: shift(day, 8), end: shift(day, 9), stop: true, cta: true },
      ],
    },
    'revenue_manager',
  )
  expect(await flush()).toBe(1)
  expect(fake.sent.map((s) => s.path)).toEqual(['/restrictions'])
  const line = (id: string) => fake.sent[0].values.find((v) => v.rate_plan_id === id)
  expect(fake.sent[0].values).toHaveLength(3)
  expect(line(twin.remote)).toMatchObject({ rate: '333.00', date_from: day, date_to: day, max_stay: 0 })
  expect(line(double.remote)).toMatchObject({
    rate: '312.66',
    min_stay_arrival: 2,
    date_from: shift(day, 4),
    date_to: shift(day, 13),
  })
  expect(line(breakfast.remote)).toMatchObject({
    rate: '120.00',
    stop_sell: true,
    closed_to_arrival: true,
  })
  // A field left out keeps what was there.
  await act({ action: 'rates', lines: [{ plan: twin.id, start: day, end: shift(day, 1), max: 4 }] })
  await act({ action: 'rates', lines: [{ plan: twin.id, start: day, end: shift(day, 1), min: 6 }] })
  expect(
    await rows(
      'select price::float,min_stay min,max_stay max from daily_rate_overrides where rate_plan_id=$1',
      [twin.id],
    ),
  ).toEqual([{ price: 333, min: 6, max: 6 }])
  await expect(
    act({ action: 'rates', lines: [{ plan: twin.id, start: day, end: shift(day, 1) }] }),
  ).rejects.toThrow()
  await expect(
    act(
      { action: 'rates', lines: [{ plan: twin.id, start: day, end: shift(day, 1), price: 1 }] },
      'front_desk',
    ),
  ).rejects.toMatchObject({ statusCode: 403 })
})
it('P35 a booking sends the new room count to every rate through one availability line', async () => {
  const { plan } = await hotel()
  const day = shift(await today(), 40)
  await act({ action: 'book', unit: f.rooms[0], guest: 'Jo', start: day, end: shift(day, 2) })
  await flush()
  expect(fake.sent[0]).toMatchObject({
    path: '/availability',
    values: [{ availability: 7, date_from: day, date_to: shift(day, 1) }],
  })
  // A single room has no other door to run into, so its prices and rules did not change.
  await tenant(f.org, (tx) =>
    tx.rows("update units set status='archived' where unit_type_id=$1 and unit_number<>'A'", [
      plan('Double', 'Flexible').type,
    ]),
  )
  fake.sent.length = 0
  const [{ id }] = await rows<{ id: string }>("select id from units where unit_number='A'")
  await act({ action: 'block', unit: id, start: day, end: shift(day, 1) })
  await flush()
  expect(fake.sent.map((s) => [s.path, s.values.map((v) => v.availability)])).toEqual([
    ['/availability', [0]],
  ])
})
it('P29 a booking sends only the room count, unless it changes how long a stay can be', async () => {
  await hotel()
  const start = shift(await today(), 30)
  const units = await rows<{ id: string }>(
    'select id from units where unit_type_id=$1 order by unit_number',
    [f.type],
  )
  const stay = (unit: number, from: number, nights: number) => ({
    unit: units[unit].id,
    start: shift(start, from),
    end: shift(start, from + nights),
  })
  await act({ action: 'book', guest: 'Jo', ...stay(0, 0, 2) })
  await flush()
  expect(fake.sent.splice(0).map((s) => [s.path, s.values.length])).toEqual([['/availability', 1]])
  // Every other room is taken later on, so the longest stay before that night becomes shorter.
  for (const n of units.keys()) if (n > 1) await act({ action: 'block', ...stay(n, 0, 12) })
  await act({ action: 'block', ...stay(1, 10, 2) })
  await flush()
  const rules = fake.sent.splice(0).find((s) => s.path === '/restrictions')!.values
  expect(rules.length).toBeGreaterThan(0)
  expect(rules.every((v) => Number(v.max_stay) > 0)).toBe(true)
  // A price edit is always sent, also when it repeats what is there.
  await act({ action: 'rates', lines: [{ plan: f.plan, start, end: shift(start, 1), price: 100 }] })
  await flush()
  expect(fake.sent.splice(0).map((s) => s.path)).toEqual(['/restrictions'])
  // After a failure nobody knows what arrived, so the rules go out again.
  fake.state.fail = { path: '/restrictions', status: 500 }
  await act({ action: 'rates', lines: [{ plan: f.plan, start, end: shift(start, 1), price: 105 }] })
  await flush({ last: true, attempt: 4 })
  fake.sent.length = 0
  await act({ action: 'book', guest: 'Al', ...stay(1, 0, 1) })
  await flush()
  expect(fake.sent.find((s) => s.path === '/restrictions')?.values.map((v) => v.rate)).toContain(
    '105.00',
  )
})
it('P35 blocks several rooms of a type in one go, or none when too few are free', async () => {
  await hotel()
  const start = shift(await today(), 30),
    end = shift(start, 7)
  await act({ action: 'block', unit: f.rooms[0], start, end, rooms: 5 })
  expect(await flush()).toBe(1)
  expect(fake.sent.splice(0).find((s) => s.path === '/availability')!.values).toMatchObject([
    { availability: 3, date_from: start, date_to: shift(end, -1) },
  ])
  await expect(act({ action: 'block', unit: f.rooms[1], start, end })).rejects.toMatchObject({
    statusCode: 409,
  })
  const free = await rows<{ id: string }>(
    `select id from units where unit_type_id=$1 and id not in (select assigned_unit_id from reservations)`,
    [f.type],
  )
  await expect(act({ action: 'block', unit: free[0].id, start, end, rooms: 4 })).rejects.toMatchObject({
    statusCode: 409,
  })
  expect(await rows('select count(*)::int n from reservations')).toEqual([{ n: 5 }])
})
it('P33 a line Channex refuses fails on its own, and a later send clears it', async () => {
  const { plan } = await hotel()
  const twin = plan('Deluxe', 'Flexible'),
    double = plan('Double', 'Flexible')
  const day = shift(await today(), 30)
  const change = (price: number) =>
    act({
      action: 'rates',
      lines: [twin, double].map((p) => ({ plan: p.id, start: day, end: shift(day, 1), price })),
    })
  await change(50)
  fake.state.warnings = [
    { rate_plan_id: double.remote, warning: { rate: ['is below the minimum price'] } },
    // Nights that are already over are not a problem.
    { rate_plan_id: twin.remote, warning: { date_from: ['is in the past'] } },
  ]
  await flush()
  const open = () =>
    rows(
      "select external_rate_id rate,last_error from ari_deliveries where status='failed' and resolved_at is null",
    )
  expect(await open()).toEqual([
    { rate: double.remote, last_error: expect.stringContaining('minimum price') },
  ])
  expect(await rows('select kind from staff_alerts where acknowledged_at is null')).toEqual([
    { kind: 'delivery_failed' },
  ])
  await change(150)
  await flush()
  expect(await open()).toEqual([])
  expect(await rows('select kind from staff_alerts where acknowledged_at is null')).toEqual([])
})
it('P31 stays within ten updates a minute for a property but never holds back a closed night', async () => {
  const { plan } = await hotel()
  const day = shift(await today(), 30)
  const price = (n: number) =>
    act({
      action: 'rates',
      lines: [{ plan: plan('Deluxe', 'Flexible').id, start: day, end: shift(day, 1), price: n }],
    })
  let sent = 0
  for (let i = 1; i <= 12; i++) {
    await price(100 + i)
    sent += await flush()
  }
  // Setting up already used one of them.
  expect(sent).toBe(7)
  await tenant(f.org, (tx) =>
    tx.rows(
      "insert into ari_outbox(unit_type_id,start_date,end_date,reason) values($1,$2,$2,'overbooked')",
      [f.type, day],
    ),
  )
  expect(await flush()).toBe(1)
  await tenant(f.org, (tx) => tx.rows("update ari_deliveries set updated_at=now()-interval '2 minutes'"))
  // Everything that waited goes out together, at its latest value.
  expect(await flush()).toBe(1)
  expect(fake.sent.at(-1)!.values).toMatchObject([{ rate: '112.00' }])
})
it('P25 P26 saves a channel booking, its change and its cancellation before confirming each', async () => {
  const { plan, property } = await hotel()
  const { remote: rate, type } = plan('Deluxe', 'Bed & Breakfast')
  const [{ room }] = await rows<{ room: string }>(
    'select distinct external_room_id room from channel_mappings where unit_type_id=$1',
    [type],
  )
  const day = shift(await today(), 20)
  const revise = async (status: string, nights: number, booking?: string) => {
    const r = fake.book(property, [{ room, rate, start: day, end: shift(day, nights) }], {
      status,
      booking,
    })
    const payload = { booking_id: r.booking, property_id: property, revision_id: r.id }
    expect(await deliver('booking', property, payload)).toEqual({ accepted: true })
    expect(await deliver('booking', property, payload)).toEqual({ accepted: false })
    await drain()
    return r
  }
  const stays = () =>
    rows(
      `select channel_code channel,status,upper(stay_range) "end",guest_first_name guest,guest_email email,total_amount::float amount from reservations`,
    )
  const first = await revise('new', 2)
  expect(await stays()).toEqual([
    {
      channel: 'Booking.com',
      status: 'confirmed',
      end: shift(day, 2),
      guest: 'Ada Lovelace',
      email: 'ada@example.com',
      amount: 220,
    },
  ])
  const second = await revise('modified', 4, first.booking)
  expect(await stays()).toMatchObject([{ status: 'confirmed', end: shift(day, 4) }])
  const third = await revise('cancelled', 4, first.booking)
  expect(await stays()).toMatchObject([{ status: 'cancelled' }])
  expect(fake.acked).toEqual([first.id, second.id, third.id])
  expect(fake.asked.filter((a) => /\/bookings/.test(a))).toEqual([])
})
it('P32 collects what a missed webhook left behind and confirms only what was saved', async () => {
  const { plan, property } = await hotel()
  const { remote: rate, type } = plan('Double', 'Flexible')
  const [{ room }] = await rows<{ room: string }>(
    'select external_room_id room from channel_mappings where unit_type_id=$1',
    [type],
  )
  const start = shift(await today(), 20)
  const kept = fake.book(property, [{ room, rate, start, end: shift(start, 1) }])
  const unmatched = fake.book(property, [{ room: null, rate: null, start, end: shift(start, 1) }])
  // Someone else's hotel is none of this workspace's business.
  fake.book(randomUUID(), [{ room, rate, start, end: shift(start, 1) }])
  await collect([f.org], fake.channex, 0)
  await drain()
  expect(fake.acked).toEqual([kept.id])
  expect(await rows('select status from webhook_inbox order by status')).toEqual([
    { status: 'failed' },
    { status: 'processed' },
  ])
  expect(await rows('select kind from staff_alerts')).toEqual([{ kind: 'webhook_failed' }])
  // A confirmation that was lost after saving is sent again. The unmatched booking stays open.
  fake.acked.length = 0
  await collect([f.org], fake.channex, 0)
  await drain()
  expect(fake.acked).toEqual([kept.id])
  expect(unmatched.id).not.toBe(kept.id)
  expect(await rows('select id from reservations')).toHaveLength(1)
})
it('F03 carries guest messages both ways and turns connection problems into alerts', async () => {
  const { plan, property } = await hotel()
  const { remote: rate, type } = plan('Double', 'Flexible')
  const [{ room }] = await rows<{ room: string }>(
    'select external_room_id room from channel_mappings where unit_type_id=$1',
    [type],
  )
  const start = shift(await today(), 20)
  const { id, booking } = fake.book(property, [{ room, rate, start, end: shift(start, 1) }])
  await deliver('booking', property, { revision_id: id, booking_id: booking })
  const message = (sender: string, text: string) =>
    deliver('message', property, {
      id: randomUUID(),
      message: text,
      sender,
      property_id: property,
      booking_id: booking,
      message_thread_id: 'thread-1',
      attachments: [],
      have_attachment: false,
    })
  await message('guest', 'Can we arrive late?')
  await message('property', 'Sent from the extranet')
  await deliver('disconnect_channel', property, { channel_name: 'Booking.com' })
  await deliver('review', property, {})
  await drain()
  expect(await rows('select body,sender,thread_id thread from messages')).toEqual([
    { body: 'Can we arrive late?', sender: 'guest', thread: 'thread-1' },
  ])
  expect(await rows('select kind,message from staff_alerts')).toEqual([
    { kind: 'channel_disconnected', message: expect.stringContaining('Booking.com') },
  ])
  expect(await rows("select id from webhook_inbox where status<>'processed'")).toEqual([])
  const [stay] = await rows<{ id: string }>('select id from reservations')
  await act({ action: 'reply', id: stay.id, body: 'Yes, any time' })
  await sendMessages(f.org, { channex: fake.channex })
  expect(fake.replies).toEqual([{ thread: 'thread-1', body: { message: { message: 'Yes, any time' } } }])
})
it('P32 the nightly comparison never asks for the booking list Channex does not allow', async () => {
  await hotel()
  await reconcile(f.org, { channex: fake.channex })
  expect(fake.asked.filter((a) => /\/bookings/.test(a))).toEqual([])
  expect(await rows('select kind from drift_reports')).toEqual([])
  await flush()
  expect(fake.sent.map((s) => s.path)).toEqual(['/availability', '/restrictions'])
})
it('P21 opens the channel screen only for managers, and says what is missing', async () => {
  const c = await client(f.org, { owner: 'owner', rate: 'revenue_manager', desk: 'front_desk' })
  vi.stubEnv('CHANNEX_API_KEY', 'platform')
  try {
    await cache().del('channex:setup:' + f.property)
    const open = (user: string) => c.post(user, '/channex/open', { property: f.property })
    expect((await open('desk')).statusCode).toBe(403)
    expect((await open('rate')).statusCode).toBe(403)
    expect((await c.get('desk', '/rooms')).statusCode).toBe(403)
    const listed = (await c.get('rate', '/rooms')).json()
    expect(listed).toMatchObject({
      channex: true,
      properties: [
        {
          name: 'Harbor',
          connected: false,
          rooms: [{ name: 'Deluxe', units: 8, plans: [{ main: true }] }],
        },
      ],
    })
    const opened = await open('owner')
    expect(opened.statusCode).toBe(200)
    const url = new URL(opened.json<{ url: string }>().url)
    expect(url.origin).toBe(new URL(fake.url).origin)
    expect(url.pathname).toBe('/auth/exchange')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      oauth_session_key: 'one-time',
      app_mode: 'headless',
      redirect_to: '/channels',
      property_id: fake.made[0].id,
    })
    expect((await c.get('owner', '/rooms')).json()).toMatchObject({ properties: [{ connected: true }] })
    await tenant(f.org, (tx) => tx.rows('update properties set email=null'))
    const missing = await open('owner')
    expect(missing.statusCode).toBe(409)
    expect(missing.json<{ error: string }>().error).toContain('contact')
    vi.stubEnv('CHANNEX_API_KEY', '')
    expect((await open('owner')).statusCode).toBe(409)
  } finally {
    await c.close()
  }
})
it('P20 adopts a room or rate whose creation was never answered, instead of stopping there', async () => {
  for (const path of ['/room_types', '/rate_plans', '/webhooks']) {
    fake.state.lose = path
    await expect(provision(f.org, f.property, fake.channex)).rejects.toMatchObject({ status: 502 })
  }
  await provision(f.org, f.property, fake.channex)
  expect(fake.made.map((m) => m.path)).toEqual([
    '/properties',
    '/room_types',
    '/rate_plans',
    '/webhooks',
  ])
  expect(await rows('select external_room_id room,external_rate_id rate from channel_mappings')).toEqual(
    [{ room: fake.made[1].id, rate: fake.made[2].id }],
  )
})
it('P20 lets a property that Channex has removed be connected again', async () => {
  await hotel()
  const old = fake.made[0].id
  fake.remove(old)
  await act({ action: 'unit_type_update', id: f.type, room: 'Renamed' })
  await refresh(f.org, fake.channex)
  expect(await rows('select kind from channex_links')).toEqual([])
  expect(await rows('select id from channel_mappings')).toEqual([])
  expect(await rows('select message from staff_alerts where acknowledged_at is null')).toEqual([
    { message: expect.stringContaining('Connect') },
  ])
  expect(fake.made).toEqual([])
  // The same when nothing changed and the owner simply opens the screen again.
  await provision(f.org, f.property, fake.channex)
  await flush()
  fake.remove(fake.made[0].id)
  fake.sent.length = 0
  const { hotel: next } = await provision(f.org, f.property, fake.channex, true)
  expect(next).toBe(fake.made[0].id)
  await flush()
  expect(fake.sent.map((s) => s.path)).toEqual(['/availability', '/restrictions'])
  expect(fake.sent[0].values[0].property_id).toBe(next)
})
it('P20 keeps its place while one setup is still running', async () => {
  let release = () => {}
  const first = exclusive(f.property, () => new Promise<void>((done) => (release = done)))
  await vi.waitFor(async () => expect(await exclusive(f.property, async () => 1)).toBeNull())
  // A lock that ran out and went to someone else is not ours to remove.
  await cache().set('channex:setup:' + f.property, 'someone else', 'EX', 30)
  release()
  await first
  expect(await exclusive(f.property, async () => 1)).toBeNull()
  await cache().del('channex:setup:' + f.property)
})
it('P32 tries a booking again when only the connection had failed', async () => {
  const { plan, property } = await hotel()
  const { remote: rate, type } = plan('Double', 'Flexible')
  const [{ room }] = await rows<{ room: string }>(
    'select external_room_id room from channel_mappings where unit_type_id=$1',
    [type],
  )
  const start = shift(await today(), 20)
  const { id, booking } = fake.book(property, [{ room, rate, start, end: shift(start, 1) }])
  await deliver('booking', property, { revision_id: id, booking_id: booking })
  for (let i = 0; i < 5; i++) {
    fake.state.fail = { path: '/booking_revisions/' + id, status: 503 }
    await rows('update webhook_inbox set retry_at=now()')
    await drain()
  }
  expect(await rows('select status from webhook_inbox')).toEqual([{ status: 'failed' }])
  await collect([f.org], fake.channex, 0)
  await drain()
  expect(await rows('select status from webhook_inbox')).toEqual([{ status: 'processed' }])
  expect(fake.acked).toEqual([id])
  expect(await rows('select kind from staff_alerts where acknowledged_at is null')).toEqual([])
})
it('P35 closes a night at once when a direct booking takes the last room', async () => {
  const { plan } = await hotel()
  const { type } = plan('Double', 'Flexible')
  const units = await rows<{ id: string }>('select id from units where unit_type_id=$1', [type])
  const start = shift(await today(), 40)
  for (const u of units)
    await act({ action: 'book', unit: u.id, guest: 'Jo', start, end: shift(start, 1) })
  expect(
    await rows('select reason from ari_outbox where start_date=$1 order by created_at', [start]),
  ).toEqual([{ reason: 'confirmed' }, { reason: 'confirmed' }, { reason: 'sold_out' }])
})
it('P35 takes a closed unit off sale for every published night', async () => {
  await hotel()
  await act({ action: 'unit_update', id: f.rooms[0], status: 'maintenance' })
  await flush()
  const first = await today()
  expect(fake.sent[0].values).toMatchObject([
    { availability: 7, date_from: first, date_to: shift(first, 499) },
  ])
})
it('P33 reads a warning that names no room or rate without repeating the update', async () => {
  const { plan } = await hotel()
  const day = shift(await today(), 30)
  await act({
    action: 'rates',
    lines: [{ plan: plan('Deluxe', 'Flexible').id, start: day, end: shift(day, 1), price: 70 }],
  })
  fake.state.warnings = ['Something was ignored']
  await flush()
  expect(fake.sent).toHaveLength(1)
  expect(
    await rows("select last_error from ari_deliveries where status='failed' and resolved_at is null"),
  ).toEqual([{ last_error: expect.stringContaining('Something was ignored') }])
})
it('F06 a season prices nights that only had rules, and leaves those rules when it ends', async () => {
  const [{ id: plan }] = await rows<{ id: string }>('select id from rate_plans')
  const start = shift(await today(), 30)
  const night = (n: number) => ({ plan, start: shift(start, n), end: shift(start, n + 1) })
  await act({ action: 'rates', lines: [{ ...night(0), min: 2 }] })
  await act({
    action: 'rule_add',
    kind: 'season',
    name: 'Summer',
    rrule: 'FREQ=DAILY;COUNT=1',
    start,
    nights: 3,
    unit: f.rooms[0],
    price: 300,
    min: 3,
  })
  await act({ action: 'rates', lines: [{ ...night(1), stop: true }] })
  const nights = () =>
    rows('select price::float,min_stay min,stop_sell stop from daily_rate_overrides order by stay_date')
  expect(await nights()).toEqual([
    { price: 300, min: 2, stop: false },
    { price: 300, min: 3, stop: true },
    { price: 300, min: 3, stop: false },
  ])
  const [rule] = await rows<{ id: string }>('select id from recurring_rules')
  await act({ action: 'rule_remove', id: rule.id })
  expect(await nights()).toEqual([
    { price: null, min: 2, stop: false },
    { price: null, min: 1, stop: true },
  ])
})
it('P20 refuses to start live with a key but no address, which would quietly use the test system', () => {
  const channex = (env: Record<string, string>) =>
    productionProblems({ NODE_ENV: 'production', CHANNEX_API_KEY: 'k', ...env }, 'worker').filter((p) =>
      /^(CHANNEX|APP_ORIGIN)/.test(p),
    )
  const url = 'https://app.channex.io/api/v1',
    origin = 'https://hotel.example'
  expect(channex({ CHANNEX_URL: url, APP_ORIGIN: origin })).toEqual([])
  expect(channex({ APP_ORIGIN: origin })).toEqual(['CHANNEX_URL is missing'])
  expect(channex({ CHANNEX_URL: 'http://app.channex.io', APP_ORIGIN: origin })).toHaveLength(1)
  expect(channex({ CHANNEX_URL: url })).toEqual(['APP_ORIGIN is missing'])
  expect(channex({ CHANNEX_API_KEY: '' })).toEqual([])
})
