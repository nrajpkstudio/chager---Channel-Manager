import { z } from 'zod'
import { production } from '../config'
import { note, outbound, RemoteError, retryAfter } from './http'
export { RemoteError }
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
  // Ordering facts from the provider. A larger revision, or a later update time, wins.
  revision: z.number().int().nonnegative().optional(),
  updatedAt: z.iso.datetime({ offset: true }).optional(),
  // Rooms of one provider booking share a group, so a room dropped from it can be released.
  group: z.string().optional(),
})
export type Reservation = z.infer<typeof reservation>
export type Credentials = Record<string, string>
export interface Inventory {
  room: string
  day: string
  available: number
}
export interface Adapter {
  providerCode: string
  pushARI(c: Credentials, d: Delta[], id: string): Promise<void>
  parseWebhook(c: Credentials, body: unknown): Promise<Reservation[]>
  pullReservations(c: Credentials, property: string, since: string): Promise<Reservation[]>
  /** What the provider currently sells, or null when it cannot say. */
  pullAvailability(
    c: Credentials,
    property: string,
    from: string,
    to: string,
  ): Promise<Inventory[] | null>
  send(c: Credentials, thread: string, body: string, attachment?: string): Promise<void>
}
const simulate = (path: string) =>
  note({ correlation: crypto.randomUUID(), method: 'MOCK', path, status: 200, ms: 0 })
export class MockOTA implements Adapter {
  providerCode = 'mock'
  pushes = new Map<string, Delta[]>()
  bookings: Reservation[] = []
  messages: { thread: string; body: string; attachment?: string }[] = []
  inventory = new Map<string, Inventory & { property: string }>()
  async pushARI(_c: Credentials, d: Delta[], id: string) {
    simulate('/ari')
    this.pushes.set(id, d)
    for (const v of d)
      this.inventory.set(v.externalRoomId + v.startDate, {
        property: v.externalPropertyId,
        room: v.externalRoomId,
        day: v.startDate,
        available: v.availability,
      })
  }
  async parseWebhook(_c: Credentials, body: unknown) {
    return z.array(reservation).parse(body)
  }
  async pullReservations(_c: Credentials, property: string) {
    simulate('/bookings')
    return this.bookings.filter((b) => b.externalPropertyId === property)
  }
  async pullAvailability(_c: Credentials, property: string, from: string, to: string) {
    simulate('/availability')
    const known = [...this.inventory.values()].filter((i) => i.property === property)
    return known.length ? known.filter((i) => i.day >= from && i.day <= to) : null
  }
  async send(_c: Credentials, thread: string, body: string, attachment?: string) {
    simulate('/messages')
    this.messages.push({ thread, body, attachment })
  }
}
// Channex sends naive UTC timestamps.
const instant = (value?: string | null) => {
  if (!value) return undefined
  const time = Date.parse(/(Z|[+-]\d\d:?\d\d)$/.test(value) ? value : value.replace(' ', 'T') + 'Z')
  return Number.isNaN(time) ? undefined : new Date(time).toISOString()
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
  updated_at: z.string().nullish(),
  inserted_at: z.string().nullish(),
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
      updatedAt: instant(b.updated_at ?? b.inserted_at),
      group: b.booking_id ?? b.id,
    }),
  )
}
export class Channex implements Adapter {
  providerCode = 'channex'
  constructor(private origin = process.env.CHANNEX_URL ?? 'https://staging.channex.io/api/v1') {}
  async request(c: Credentials, path: string, body?: unknown, id?: string): Promise<unknown> {
    const r = await outbound(this.origin + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        'user-api-key': c.apiKey,
        'Content-Type': 'application/json',
        ...(id ? { 'Idempotency-Key': id } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    })
    if (!r.ok) throw new RemoteError(r.status, retryAfter(r.headers.get('retry-after')))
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
  async pullAvailability(c: Credentials, property: string, from: string, to: string) {
    const params = new URLSearchParams({
      'filter[property_id]': property,
      'filter[date][gte]': from,
      'filter[date][lte]': to,
    })
    const { data } = z
      .object({ data: z.record(z.string(), z.record(z.string(), z.number())) })
      .parse(await this.request(c, '/availability?' + params))
    return Object.entries(data).flatMap(([room, nights]) =>
      Object.entries(nights).map(([day, available]) => ({ room, day, available })),
    )
  }
  async send(c: Credentials, thread: string, body: string, attachment?: string) {
    await this.request(c, '/message_threads/' + encodeURIComponent(thread) + '/messages', {
      message: { message: body, attachment },
    })
  }
  async syncListingContent(c: Credentials, propertyId: string, content: Record<string, unknown>) {
    const res = await outbound(this.origin + '/properties/' + encodeURIComponent(propertyId), {
      method: 'PUT',
      headers: { 'user-api-key': c.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ property: content }),
    })
    if (!res.ok) throw new RemoteError(res.status, retryAfter(res.headers.get('retry-after')))
  }
}
// The simulator does not exist in production, so no connection can quietly sync to nowhere.
export const adapters: Record<string, Adapter> = {
  ...(production() ? {} : { mock: new MockOTA() }),
  channex: new Channex(),
}
