import { z } from 'zod'
import { verify } from '../security'
export interface Delta {
  externalPropertyId: string
  externalRoomId: string
  externalRateId: string
  startDate: string
  endDate: string
  availability: number
  rate: number
  minStay: number
  maxStay: number
  stopSell: boolean
  closedToArrival: boolean
  closedToDeparture: boolean
}
export const reservation = z.object({
  channelCode: z.string().min(1),
  externalReservationId: z.string().min(1),
  externalPropertyId: z.string(),
  externalRoomId: z.string(),
  externalRateId: z.string().optional(),
  status: z.enum(['confirmed', 'modified', 'cancelled']),
  checkIn: z.iso.date(),
  checkOut: z.iso.date(),
  guest: z.object({
    firstName: z.string(),
    lastName: z.string(),
    email: z.string().optional(),
    phone: z.string().optional(),
  }),
  occupancy: z.object({ adults: z.number().int().positive(), children: z.number().int().nonnegative() }),
  totalAmount: z.number().nonnegative(),
  currency: z.string().length(3),
})
export type Reservation = z.infer<typeof reservation>
export type Credentials = Record<string, string>
export class RemoteError extends Error {
  constructor(public status: number) {
    super('Channel responded ' + status)
  }
}
export interface Adapter {
  providerCode: string
  pushARI(c: Credentials, d: Delta[], id: string): Promise<void>
  parseWebhook(c: Credentials, body: unknown): Promise<Reservation[]>
  pullReservations(c: Credentials, property: string, since: string): Promise<Reservation[]>
  send(c: Credentials, thread: string, body: string, attachment?: string): Promise<void>
}
export function validSignature(key: string, body: string, header: string) {
  return verify(key, body, header.replace(/^sha256=/, ''))
}
export class MockOTA implements Adapter {
  providerCode = 'mock'
  pushes = new Map<string, Delta[]>()
  bookings: Reservation[] = []
  messages: { thread: string; body: string; attachment?: string }[] = []
  async pushARI(_c: Credentials, d: Delta[], id: string) {
    this.pushes.set(id, d)
  }
  async parseWebhook(_c: Credentials, body: unknown) {
    return z.array(reservation).parse(body)
  }
  async pullReservations(c: Credentials, property: string) {
    return this.bookings.filter((b) => b.externalPropertyId === property)
  }
  async send(_c: Credentials, thread: string, body: string, attachment?: string) {
    this.messages.push({ thread, body, attachment })
  }
}
const attributes = z.object({
  id: z.string(),
  property_id: z.string(),
  ota_name: z.string(),
  status: z.string(),
  currency: z.string(),
  customer: z.object({
    name: z.string(),
    surname: z.string().nullish(),
    mail: z.string().nullish(),
    phone: z.string().nullish(),
  }),
  rooms: z.array(
    z.object({
      room_type_id: z.string(),
      rate_plan_id: z.string().nullish(),
      checkin_date: z.iso.date(),
      checkout_date: z.iso.date(),
      amount: z.coerce.number(),
      occupancy: z.object({ adults: z.number(), children: z.number().default(0) }),
    }),
  ),
  booking_id: z.string().optional(),
})
export function normalize(raw: unknown) {
  const b = attributes.parse(raw)
  return b.rooms.map((r, i) =>
    reservation.parse({
      channelCode: b.ota_name,
      externalReservationId: (b.booking_id ?? b.id) + (i ? '-' + i : ''),
      externalPropertyId: b.property_id,
      externalRoomId: r.room_type_id,
      externalRateId: r.rate_plan_id ?? undefined,
      status:
        b.status === 'cancelled' ? 'cancelled' : b.status === 'modified' ? 'modified' : 'confirmed',
      checkIn: r.checkin_date,
      checkOut: r.checkout_date,
      guest: {
        firstName: b.customer.name,
        lastName: b.customer.surname ?? '',
        email: b.customer.mail ?? undefined,
        phone: b.customer.phone ?? undefined,
      },
      occupancy: r.occupancy,
      totalAmount: r.amount,
      currency: b.currency,
    }),
  )
}
export class Channex implements Adapter {
  providerCode = 'channex'
  constructor(private origin = process.env.CHANNEX_URL ?? 'https://staging.channex.io/api/v1') {}
  async request(c: Credentials, path: string, body?: unknown, id?: string): Promise<unknown> {
    const r = await fetch(this.origin + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        'user-api-key': c.apiKey,
        'Content-Type': 'application/json',
        ...(id ? { 'Idempotency-Key': id } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(12000),
      redirect: 'error',
    })
    if (!r.ok) throw new RemoteError(r.status)
    return r.status === 204 ? null : r.json()
  }
  async pushARI(c: Credentials, d: Delta[], id: string) {
    const interval = (v: Delta) => ({
      property_id: v.externalPropertyId,
      date_from: v.startDate,
      date_to: v.endDate,
    })
    await this.request(
      c,
      '/availability',
      {
        values: d.map((v) => ({
          ...interval(v),
          room_type_id: v.externalRoomId,
          availability: v.availability,
        })),
      },
      id + '-inventory',
    )
    await this.request(
      c,
      '/restrictions',
      {
        values: d.map((v) => ({
          ...interval(v),
          rate_plan_id: v.externalRateId,
          rate: v.rate.toFixed(2),
          min_stay_arrival: v.minStay,
          max_stay: v.maxStay,
          stop_sell: v.stopSell,
          closed_to_arrival: v.closedToArrival,
          closed_to_departure: v.closedToDeparture,
        })),
      },
      id + '-prices',
    )
  }
  async parseWebhook(c: Credentials, body: unknown) {
    const { payload } = z.object({ payload: z.object({ booking_id: z.string() }) }).parse(body)
    const result = await this.request(c, '/bookings/' + encodeURIComponent(payload.booking_id))
    return normalize(z.object({ data: z.object({ attributes }) }).parse(result).data.attributes)
  }
  async pullReservations(c: Credentials, property: string, since: string) {
    const bookings: Reservation[] = []
    for (let page = 1; ; page++) {
      const params = new URLSearchParams({
        'filter[property_id]': property,
        'filter[updated_at][gte]': since,
        'pagination[page]': String(page),
        'pagination[limit]': '100',
      })
      const response = await this.request(c, '/bookings?' + params)
      const { data } = z.object({ data: z.array(z.object({ attributes })) }).parse(response)
      bookings.push(...data.flatMap((d) => normalize(d.attributes)))
      if (data.length < 100) return bookings
    }
  }
  async send(c: Credentials, thread: string, body: string, attachment?: string) {
    await this.request(c, '/message_threads/' + encodeURIComponent(thread) + '/messages', {
      message: { message: body, attachment },
    })
  }
  async syncListingContent(c: Credentials, propertyId: string, content: Record<string, unknown>) {
    const res = await fetch(this.origin + '/properties/' + encodeURIComponent(propertyId), {
      method: 'PUT',
      headers: { 'user-api-key': c.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ property: content }),
      signal: AbortSignal.timeout(12000),
      redirect: 'error',
    })
    if (!res.ok) throw new RemoteError(res.status)
  }
}
export const adapters: Record<string, Adapter> = { mock: new MockOTA(), channex: new Channex() }
