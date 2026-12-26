import { z } from 'zod'
import { production } from '../config'
import { shift } from '../ari-engine'
import { note, outbound, refer, RemoteError, retryAfter } from './http'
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
  /** The half that did not change and need not be sent. */
  skip?: 'rooms' | 'prices'
}
/** A line the provider read and refused, although it accepted the request. */
export interface Rejection {
  room?: string
  rate?: string
  reason: string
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
  /** How many nights ahead the provider keeps, counted from today. */
  horizon?: number
  pushARI(c: Credentials, d: Delta[], id: string): Promise<Rejection[] | void>
  parseWebhook(c: Credentials, body: unknown): Promise<Reservation[]>
  /** Tells the provider its event is safely stored, for those that keep offering it until then. */
  acknowledge?(c: Credentials, body: unknown): Promise<void>
  /** Bookings as the provider lists them, or null when it only offers changes. */
  pullReservations(c: Credentials, property: string, since: string): Promise<Reservation[] | null>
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
  amount: z.coerce.number().nullish(),
  customer: z.object({
    name: z.string(),
    surname: z.string().nullish(),
    mail: z.string().nullish(),
    phone: z.string().nullish(),
  }),
  rooms: z
    .array(
      z.object({
        // Empty when the channel's room is not matched to one of ours.
        room_type_id: z.string().nullish(),
        rate_plan_id: z.string().nullish(),
        is_cancelled: z.boolean().nullish(),
        checkin_date: z.iso.date(),
        checkout_date: z.iso.date(),
        amount: z.coerce.number(),
        occupancy: z.object({ adults: z.number(), children: z.number().default(0) }),
      }),
    )
    .min(1),
  booking_id: z.string().optional(),
  updated_at: z.string().nullish(),
  inserted_at: z.string().nullish(),
})
export function normalize(raw: unknown) {
  const b = attributes.parse(raw)
  // Breakfast and other extras are only in the total, so the first room carries them.
  const rooms = b.rooms.reduce((sum, r) => sum + r.amount, 0)
  const extras = Math.max(0, Math.round(((b.amount ?? rooms) - rooms) * 100) / 100)
  return b.rooms.map((r, i) =>
    reservation.parse({
      channelCode: b.ota_name,
      externalReservationId: (b.booking_id ?? b.id) + (i ? '-' + i : ''),
      externalPropertyId: b.property_id,
      externalRoomId: r.room_type_id ?? '',
      externalRateId: r.rate_plan_id ?? undefined,
      status:
        b.status === 'cancelled' || r.is_cancelled
          ? 'cancelled'
          : b.status === 'modified'
            ? 'modified'
            : 'confirmed',
      checkIn: r.checkin_date,
      checkOut: r.checkout_date,
      guest: {
        firstName: b.customer.name,
        lastName: b.customer.surname ?? '',
        email: b.customer.mail ?? undefined,
        phone: b.customer.phone ?? undefined,
      },
      occupancy: r.occupancy,
      totalAmount: r.amount + (i ? 0 : extras),
      currency: b.currency,
      updatedAt: instant(b.updated_at ?? b.inserted_at),
      group: b.booking_id ?? b.id,
    }),
  )
}
const staging = 'https://staging.channex.io/api/v1'
const answer = z.object({
  data: z.array(z.object({ id: z.string() })).nullish(),
  meta: z
    .object({
      warnings: z
        .array(
          z.union([
            z.object({
              room_type_id: z.string().nullish(),
              rate_plan_id: z.string().nullish(),
              warning: z.unknown(),
            }),
            // Plain text names no line, so it counts against everything that was sent.
            z
              .string()
              .transform((warning) => ({ room_type_id: undefined, rate_plan_id: undefined, warning })),
          ]),
        )
        .nullish(),
    })
    .nullish(),
})
const failure = z.object({
  errors: z.object({ details: z.unknown().optional(), title: z.string().optional() }),
})
const listed = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      attributes: z.record(z.string(), z.unknown()),
      relationships: z
        .object({ room_type: z.object({ data: z.object({ id: z.string() }).nullish() }).nullish() })
        .nullish(),
    }),
  ),
})
const revision = z.object({ data: z.object({ attributes }) })
const change = z.object({
  payload: z.object({ revision_id: z.string().nullish(), booking_revision_id: z.string().nullish() }),
})
const revisionOf = (body: unknown) => {
  const { payload } = change.parse(body)
  return encodeURIComponent(z.string().parse(payload.revision_id ?? payload.booking_revision_id))
}
type Line = { from: string; to: string; key: string; fields: object }
/** Joins neighbouring nights with the same values, so a quiet year is one line instead of 365. */
function ranges(lines: Line[]) {
  const place = (l: Line) => l.key + l.from
  // Rates of one room each bring its count for the same night. Once is enough.
  const nights = [...new Map(lines.map((l) => [place(l), l])).values()]
  const joined: Line[] = []
  for (const line of nights.sort((a, b) => place(a).localeCompare(place(b)))) {
    const last = joined.at(-1)
    if (
      last &&
      last.key === line.key &&
      shift(last.to, 1) === line.from &&
      JSON.stringify(last.fields) === JSON.stringify(line.fields)
    )
      last.to = line.to
    else joined.push({ ...line })
  }
  return joined.map((l) => ({ ...l.fields, date_from: l.from, date_to: l.to }))
}
export class Channex implements Adapter {
  providerCode = 'channex'
  horizon = 500
  constructor(private fixed?: string) {}
  get origin() {
    return this.fixed ?? process.env.CHANNEX_URL ?? staging
  }
  /** One key covers the whole business, so customers never hold or enter one. */
  get ready() {
    return Boolean(process.env.CHANNEX_API_KEY)
  }
  private async request(
    path: string,
    {
      c = {},
      method,
      body,
      id,
      timeout,
    }: {
      c?: Credentials
      method?: string
      body?: unknown
      id?: string
      timeout?: number
    } = {},
  ): Promise<unknown> {
    const r = await outbound(
      this.origin + path,
      {
        method: method ?? (body ? 'POST' : 'GET'),
        headers: {
          'user-api-key': c.apiKey ?? process.env.CHANNEX_API_KEY ?? '',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...(id ? { 'Idempotency-Key': id } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      },
      timeout,
    )
    if (!r.ok) {
      const { errors } = failure.safeParse(await r.json().catch(() => null)).data ?? {}
      throw new RemoteError(
        r.status,
        retryAfter(r.headers.get('retry-after')),
        errors?.details ? JSON.stringify(errors.details).slice(0, 300) : errors?.title,
      )
    }
    return r.status === 204 ? null : r.json()
  }
  /** At most one request for room counts and one for prices, however many rooms and rates changed. */
  async pushARI(c: Credentials, d: Delta[], id: string) {
    const rejected: Rejection[] = []
    const post = async (path: string, name: string, lines: Line[]) => {
      if (!lines.length) return
      const result = answer.parse(
        await this.request(path, { c, body: { values: ranges(lines) }, id: id + name, timeout: 30000 }),
      )
      refer((result.data ?? []).map((t) => t.id))
      for (const w of result.meta?.warnings ?? []) {
        const reason = JSON.stringify(w.warning ?? 'Refused')
        // Nights that ended while this was on its way need no update.
        if (/\bpast\b/i.test(reason)) continue
        rejected.push({ room: w.room_type_id ?? undefined, rate: w.rate_plan_id ?? undefined, reason })
      }
    }
    const line = (v: Delta, key: string, fields: object): Line => ({
      key,
      from: v.startDate,
      to: v.endDate,
      fields: { property_id: v.externalPropertyId, ...fields },
    })
    await post(
      '/availability',
      '-inventory',
      d
        .filter((v) => v.skip !== 'rooms')
        .map((v) =>
          line(v, v.externalRoomId, { room_type_id: v.externalRoomId, availability: v.availability }),
        ),
    )
    await post(
      '/restrictions',
      '-prices',
      d
        .filter((v) => v.skip !== 'prices')
        .map((v) =>
          line(v, v.externalRateId, {
            rate_plan_id: v.externalRateId,
            // A price of nothing is refused, and nobody means to sell at it.
            ...(v.rate > 0 ? { rate: v.rate.toFixed(2) } : {}),
            min_stay_arrival: v.minStay,
            // Zero means no longest stay.
            max_stay: v.maxStay >= 365 ? 0 : v.maxStay,
            stop_sell: v.stopSell || v.rate <= 0,
            closed_to_arrival: v.closedToArrival,
            closed_to_departure: v.closedToDeparture,
          }),
        ),
    )
    return rejected
  }
  async parseWebhook(c: Credentials, body: unknown) {
    const result = await this.request('/booking_revisions/' + revisionOf(body), { c })
    return normalize(revision.parse(result).data.attributes)
  }
  /** Channex hides the guest's details after this, so it must follow saving them. */
  async acknowledge(c: Credentials, body: unknown) {
    await this.request('/booking_revisions/' + revisionOf(body) + '/ack', { c, method: 'POST' })
  }
  /** Everything not confirmed yet, for every hotel on the account. */
  async feed() {
    const size = 100,
      open: { id: string; property: string; booking: string }[] = []
    for (let page = 1; page <= 20; page++) {
      const params = new URLSearchParams({
        'pagination[page]': String(page),
        'pagination[limit]': String(size),
      })
      const { data } = z
        .object({
          data: z.array(
            z.object({
              id: z.string(),
              attributes: z.object({ property_id: z.string(), booking_id: z.string() }),
            }),
          ),
        })
        .parse(await this.request('/booking_revisions/feed?' + params))
      open.push(
        ...data.map(({ id, attributes: a }) => ({ id, property: a.property_id, booking: a.booking_id })),
      )
      if (data.length < size) break
    }
    return open
  }
  // Channex offers changes until they are confirmed, not a list to compare with. See feed().
  async pullReservations() {
    return null
  }
  async pullAvailability(c: Credentials, property: string, from: string, to: string) {
    const params = new URLSearchParams({
      'filter[property_id]': property,
      'filter[date][gte]': from,
      'filter[date][lte]': to,
    })
    const { data } = z
      .object({ data: z.record(z.string(), z.record(z.string(), z.number())) })
      .parse(await this.request('/availability?' + params, { c }))
    return Object.entries(data).flatMap(([room, nights]) =>
      Object.entries(nights).map(([day, available]) => ({ room, day, available })),
    )
  }
  async send(c: Credentials, thread: string, body: string, attachment?: string) {
    await this.request('/message_threads/' + encodeURIComponent(thread) + '/messages', {
      c,
      // Files would have to be uploaded there first. A link reaches the guest just as well.
      body: { message: { message: attachment ? body + '\n' + attachment : body } },
    })
  }
  async create(path: string, body: object) {
    const result = await this.request(path, { body })
    return z.object({ data: z.object({ id: z.string() }) }).parse(result).data.id
  }
  /** An existing record of a property with the same distinguishing field, if there is one. */
  async lookup(path: string, property: string, match: Record<string, unknown>, room?: string) {
    const size = 100
    for (let page = 1; page <= 20; page++) {
      const params = new URLSearchParams({
        'filter[property_id]': property,
        'pagination[page]': String(page),
        'pagination[limit]': String(size),
      })
      const { data } = listed.parse(await this.request(path + '?' + params))
      const found = data.find(
        (d) =>
          Object.entries(match).every(([k, v]) => d.attributes[k] === v) &&
          (room === undefined || d.relationships?.room_type?.data?.id === room),
      )
      if (found) return found.id
      if (data.length < size) return
    }
  }
  /** Channex clears away properties that have had no channel for a while. */
  async exists(property: string) {
    try {
      await this.request('/properties/' + encodeURIComponent(property))
      return true
    } catch (e) {
      if (e instanceof RemoteError && e.status === 404) return false
      throw e
    }
  }
  async update(path: string, id: string, body: object) {
    await this.request(path + '/' + encodeURIComponent(id), { method: 'PUT', body })
  }
  /** A page of Channex where someone signs in to their own channel accounts. Works once, for 15 minutes. */
  async session(property: string, username: string) {
    const result = await this.request('/auth/one_time_token', {
      body: { one_time_token: { property_id: property, username } },
    })
    const { data } = z.object({ data: z.object({ token: z.string() }) }).parse(result)
    const url = new URL('/auth/exchange', this.origin)
    url.search = new URLSearchParams({
      oauth_session_key: data.token,
      app_mode: 'headless',
      redirect_to: '/channels',
      property_id: property,
    }).toString()
    return url.href
  }
}
export const channex = new Channex()
// The simulator does not exist in production, so no connection can quietly sync to nowhere.
export const adapters: Record<string, Adapter> = {
  ...(production() ? {} : { mock: new MockOTA() }),
  channex,
}
