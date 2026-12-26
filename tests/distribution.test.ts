import { it, expect, vi } from 'vitest'
import Fastify from 'fastify'
import { fixture } from './fixture'
import { tenant } from '../packages/db'
import { encrypt, hookKey, sign } from '../packages/security'
import { hooks } from '../apps/api/hooks'
import { distribution } from '../apps/worker/sync'
import { processInbox } from '../apps/worker/inbox'
import { MockOTA, Channex, normalize } from '../packages/adapters'
import { enqueue } from '../packages/ari-engine'
it('accepts signed events within 50ms, deduplicates, processes and pushes one coalesced delta per tenant', async () => {
  const f = await fixture(2),
    mock = new MockOTA(),
    dist = distribution(f.org, { mock })
  const app = Fastify()
  const prior = process.env.ORG_IDS
  process.env.ORG_IDS = f.org
  try {
    await app.register(hooks)
    const address = await app.listen({ host: '127.0.0.1', port: 0 })
    await dist.worker.waitUntilReady()
    const envelope = await encrypt({ token: 'test' }, f.org + ':Airbnb')
    await tenant(f.org, async (tx) => {
      const c = await tx.one<{ id: string }>(
        "insert into channel_connections(provider_code,channel_code,encrypted_credentials,kms_key_id) values('mock','Airbnb',$1,'local_mock') returning id",
        [envelope],
      )
      await tx.rows(
        "insert into channel_mappings(channel_connection_id,unit_type_id,rate_plan_id,external_property_id,external_room_id,external_rate_id) values($1,$2,$3,'house','suite','base')",
        [c.id, f.type, f.plan],
      )
    })
    const body = JSON.stringify({
      id: 'event-1',
      event: 'booking',
      payload: [
        {
          channelCode: 'Airbnb',
          externalReservationId: 'booking-1',
          externalPropertyId: 'house',
          externalRoomId: 'suite',
          status: 'confirmed',
          checkIn: '2030-01-01',
          checkOut: '2030-01-03',
          guest: { firstName: 'Jay', lastName: 'Ray' },
          occupancy: { adults: 2, children: 0 },
          totalAmount: 400,
          currency: 'USD',
        },
      ],
    })
    const stamp = String(Date.now())
    const send = (sig: string) =>
      fetch(address + '/hooks/' + f.org + '/mock', {
        method: 'POST',
        body,
        headers: { 'content-type': 'application/json', 'x-timestamp': stamp, 'x-signature': sig },
      })
    expect((await send('bad')).status).toBe(401)
    for (const accepted of [true, false]) {
      const sig = sign(hookKey(f.org, 'mock'), stamp + '.' + body),
        before = performance.now()
      const res = await send(sig)
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ accepted })
      const ms = performance.now() - before
      console.log('Webhook round trip ms', ms)
      expect(ms).toBeLessThan(50)
    }
    expect(await processInbox(f.org)).toBe(true)
    expect(await processInbox(f.org)).toBe(false)
    await tenant(f.org, async (tx) => {
      expect(await tx.rows('select id from reservations')).toHaveLength(1)
      for (let i = 0; i < 6; i++) await enqueue(tx, f.type, '2030-01-02', '2030-01-04', 'manual_block')
    })
    expect(await dist.poll()).toBe(0)
    await new Promise((resolve) => setTimeout(resolve, 2100))
    expect(await dist.poll()).toBe(1)
    await vi.waitFor(
      async () =>
        expect(
          await tenant(f.org, (tx) => tx.rows("select id from ari_outbox where status='completed'")),
        ).toHaveLength(7),
      { timeout: 5000 },
    )
    expect(mock.pushes.size).toBe(1)
    expect(
      [...mock.pushes.values()][0].filter((d) => d.skip !== 'rooms').map((d) => d.availability),
    ).toEqual([1, 1, 2])
    expect(await dist.poll()).toBe(0)
    expect(await tenant(f.org, (tx) => tx.rows('select http_status from sync_audit_logs'))).toEqual([
      { http_status: 200 },
    ])
  } finally {
    if (prior) process.env.ORG_IDS = prior
    else delete process.env.ORG_IDS
    await app.close()
    await dist.close()
    await f.cleanup()
  }
}, 15000)
it('maps Channex inventory and restrictions over HTTP and normalizes a booking', async () => {
  const server = Fastify(),
    requests: unknown[] = []
  server.post('/*', async (req) => {
    requests.push(req.body)
    return { data: [] }
  })
  try {
    const adapter = new Channex(await server.listen({ port: 0, host: '127.0.0.1' }))
    await adapter.pushARI(
      { apiKey: 'test' },
      [
        {
          externalPropertyId: 'p',
          externalRoomId: 'u',
          externalRateId: 'r',
          startDate: '2030-03-01',
          endDate: '2030-03-03',
          rate: 155,
          availability: 2,
          minStay: 2,
          maxStay: 30,
          stopSell: false,
          closedToArrival: true,
          closedToDeparture: false,
        },
      ],
      'test',
    )
    expect(requests).toMatchObject([
      { values: [{ room_type_id: 'u', availability: 2 }] },
      { values: [{ rate_plan_id: 'r', rate: '155.00', closed_to_arrival: true }] },
    ])
    expect(
      normalize({
        id: 'a',
        property_id: 'p',
        ota_name: 'Airbnb',
        currency: 'USD',
        status: 'new',
        customer: { name: 'Ada' },
        rooms: [
          {
            room_type_id: 'u',
            checkin_date: '2030-01-01',
            checkout_date: '2030-01-02',
            amount: '90',
            occupancy: { adults: 1 },
          },
        ],
      })[0].totalAmount,
    ).toBe(90)
  } finally {
    await server.close()
  }
})
