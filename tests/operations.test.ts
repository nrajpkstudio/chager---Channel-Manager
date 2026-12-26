import { it, expect } from 'vitest'
import { tenant } from '../packages/db'
import { fixture } from './fixture'
import { mutate } from '../apps/api/operations'
import { processInbox } from '../apps/worker/inbox'
import { encrypt } from '../packages/security'
import { randomUUID } from 'node:crypto'

it('keeps booking identity across alterations and keeps a conflicting change as overbooked with an alert', async () => {
  const f = await fixture()
  try {
    const creds = await encrypt({ token: 'test' }, f.org + ':Airbnb')
    await tenant(f.org, async (tx) => {
      const c = await tx.one<{ id: string }>(
        "insert into channel_connections(provider_code,channel_code,encrypted_credentials,kms_key_id) values('mock','Airbnb',$1,'local_mock') returning id",
        [creds],
      )
      await tx.rows(
        "insert into channel_mappings(channel_connection_id,unit_type_id,rate_plan_id,external_property_id,external_room_id,external_rate_id) values($1,$2,$3,'house','suite','base')",
        [c.id, f.type, f.plan],
      )
      await mutate(tx, 'operator', 'owner', {
        action: 'block',
        unit: f.rooms[0],
        start: '2030-01-05',
        end: '2030-01-08',
      })
    })
    async function incoming(checkOut: string, status: string) {
      const payload = [
        {
          channelCode: 'Airbnb',
          externalReservationId: 'reference',
          externalPropertyId: 'house',
          externalRoomId: 'suite',
          status,
          checkIn: '2030-01-01',
          checkOut,
          guest: { firstName: 'Kay', lastName: 'Ray' },
          occupancy: { adults: 1, children: 0 },
          totalAmount: 400,
          currency: 'USD',
        },
      ]
      await tenant(f.org, (tx) =>
        tx.rows(
          "insert into webhook_inbox(provider_code,event_type,external_event_id,headers,payload) values('mock','booking',$1,'{}',$2)",
          [randomUUID(), { payload }],
        ),
      )
      expect(await processInbox(f.org)).toBe(true)
      return tenant(f.org, (tx) =>
        tx.one<{ id: string; departure: string; status: string; unit: string | null }>(
          "select id,upper(stay_range) departure,status,assigned_unit_id unit from reservations where external_reservation_id='reference'",
        ),
      )
    }
    const first = await incoming('2030-01-03', 'confirmed')
    const second = await incoming('2030-01-04', 'modified')
    expect(second.id).toBe(first.id)
    expect(second.departure).toBe('2030-01-04')
    // The channel has already accepted the longer stay, so it is kept without a room rather than dropped.
    expect(await incoming('2030-01-07', 'modified')).toEqual({
      id: first.id,
      departure: '2030-01-07',
      status: 'overbooked',
      unit: null,
    })
    expect(
      await tenant(f.org, (t) => t.rows('select kind from staff_alerts where acknowledged_at is null')),
    ).toEqual([{ kind: 'overbooked' }])
    expect(
      await tenant(f.org, (t) => t.rows("select id from ari_outbox where reason='capacity_conflict'")),
    ).toHaveLength(1)
    expect((await incoming('2030-01-04', 'cancelled')).status).toBe('cancelled')
    expect(
      await tenant(f.org, (t) => t.rows('select kind from staff_alerts where acknowledged_at is null')),
    ).toEqual([])
  } finally {
    await f.cleanup()
  }
})

it('enforces roles, restrictions, taxes and append-only auditing', async () => {
  const f = await fixture()
  try {
    const input = {
      action: 'book',
      unit: f.rooms[0],
      guest: 'Ada',
      start: '2030-05-01',
      end: '2030-05-02',
    }
    const run = (role: string, command: unknown) =>
      tenant(f.org, (tx) => mutate(tx, 'user', role, command))
    await expect(run('housekeeping', input)).rejects.toMatchObject({ statusCode: 403 })
    await run('owner', { action: 'tax', tax: 10, fee: 2 })
    await run('revenue_manager', {
      ...input,
      action: 'rate',
      price: 100,
      min: 2,
      cta: false,
      ctd: false,
      stop: false,
    })
    await expect(run('front_desk', input)).rejects.toMatchObject({ statusCode: 409 })
    await run('front_desk', { ...input, end: '2030-05-03' })
    expect(await tenant(f.org, (t) => t.one('select total_amount from reservations'))).toEqual({
      total_amount: '279.00',
    })
    await expect(tenant(f.org, (t) => t.rows('delete from audit_events'))).rejects.toMatchObject({
      code: '42501',
    })
    await expect(tenant(f.org, (t) => t.rows('delete from organizations'))).rejects.toMatchObject({
      code: '42501',
    })
  } finally {
    await f.cleanup()
  }
})
it('delivers a scheduled reply to its original guest thread only when due', async () => {
  const f = await fixture()
  try {
    const credentials = await encrypt({ token: 'test' }, f.org + ':Booking.com')
    const { id } = await tenant(f.org, async (tx) => {
      await tx.rows(
        "insert into channel_connections(provider_code,channel_code,encrypted_credentials,kms_key_id) values('mock','Booking.com',$1,'local_mock')",
        [credentials],
      )
      const booking = await tx.one<{ id: string }>(
        "insert into reservations(property_id,unit_type_id,assigned_unit_id,channel_code,external_reservation_id,status,stay_range,guest_first_name,total_amount) values($1,$2,$3,'Booking.com','ABC','confirmed','[2030-01-01,2030-01-03)','Jo',250) returning id",
        [f.property, f.type, f.rooms[0]],
      )
      await tx.rows(
        "insert into webhook_inbox(provider_code,event_type,external_event_id,headers,payload) values('mock','message',$1,'{}',$2)",
        [
          randomUUID(),
          {
            payload: {
              id: 'one',
              thread: 'thread1',
              channel: 'Booking.com',
              external: 'ABC',
              body: 'Can we leave bags?',
            },
          },
        ],
      )
      return booking
    })
    await processInbox(f.org)
    await tenant(f.org, (t) =>
      mutate(t, 'desk', 'front_desk', {
        action: 'reply',
        id,
        body: 'Yes',
        scheduled: new Date(Date.now() + 86400000).toISOString(),
      }),
    )
    const { sendMessages } = await import('../apps/worker/inbox')
    await sendMessages(f.org)
    expect(await tenant(f.org, (t) => t.one("select status from messages where sender='host'"))).toEqual(
      { status: 'queued' },
    )
    await tenant(f.org, (t) => t.rows("update messages set scheduled_at=now() where sender='host'"))
    await sendMessages(f.org)
    expect(
      await tenant(f.org, (t) => t.one("select status,thread_id from messages where sender='host'")),
    ).toEqual({ status: 'sent', thread_id: 'thread1' })
  } finally {
    await f.cleanup()
  }
})
