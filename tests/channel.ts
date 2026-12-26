import { randomUUID } from 'node:crypto'
import { tenant } from '../packages/db'
import { encrypt } from '../packages/security'
import { processInbox } from '../apps/worker/inbox'
type Hotel = { org: string; type: string; plan: string }
export async function link(f: Hotel, name = 'Airbnb', provider = 'mock', room = 'suite') {
  const credentials = await encrypt({ apiKey: 'test' }, f.org + ':' + name)
  return tenant(f.org, async (tx) => {
    const c = await tx.one<{ id: string }>(
      'insert into channel_connections(provider_code,channel_code,encrypted_credentials,kms_key_id) values($1,$2,$3,$4) returning id',
      [provider, name, credentials, credentials.keyId],
    )
    await tx.rows(
      "insert into channel_mappings(channel_connection_id,unit_type_id,rate_plan_id,external_property_id,external_room_id,external_rate_id) values($1,$2,$3,'house',$4,'base')",
      [c.id, f.type, f.plan, room],
    )
    return c.id
  })
}
export const stay = (external: string, checkIn: string, checkOut: string, more: object = {}) => ({
  channelCode: 'Airbnb',
  externalReservationId: external,
  externalPropertyId: 'house',
  externalRoomId: 'suite',
  status: 'confirmed',
  checkIn,
  checkOut,
  guest: { firstName: 'Kay', lastName: 'Ray' },
  occupancy: { adults: 1, children: 0 },
  totalAmount: 400,
  currency: 'USD',
  ...more,
})
/** Delivers provider bookings through the durable inbox, exactly as the webhook route does. */
export async function receive(org: string, payload: object[]) {
  const id = randomUUID()
  await tenant(org, (tx) =>
    tx.rows(
      "insert into webhook_inbox(provider_code,event_type,external_event_id,headers,payload) values('mock','booking',$1,'{}',$2)",
      [id, { property_id: 'house', payload }],
    ),
  )
  await processInbox(org)
  return tenant(org, (tx) =>
    tx.one<{ status: string; error_message: string | null }>(
      'select status,error_message from webhook_inbox where external_event_id=$1',
      [id],
    ),
  )
}
export const saved = (org: string, external: string) =>
  tenant(org, (tx) =>
    tx.one<{
      id: string
      status: string
      unit: string | null
      start: string
      end: string
      amount: number
    }>(
      `select id,status,assigned_unit_id unit,lower(stay_range) start,upper(stay_range) "end",total_amount::float amount
       from reservations where external_reservation_id=$1`,
      [external],
    ),
  )
