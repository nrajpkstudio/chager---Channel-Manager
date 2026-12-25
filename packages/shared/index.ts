import { z } from 'zod'
export const housekeeping = z.enum(['clean', 'dirty', 'inspecting'])
const date = z.iso.date(),
  uuid = z.uuid(),
  name = z.string().trim().min(1).max(120)
const range = { unit: uuid, start: date, end: date }
export const changeSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('rate'),
    ...range,
    price: z.number().min(0).max(10000000),
    min: z.number().int().min(1).max(365),
    cta: z.boolean(),
    ctd: z.boolean(),
    stop: z.boolean(),
  }),
  z.object({ action: z.literal('book'), ...range, guest: name, email: z.email().optional() }),
  z.object({ action: z.literal('block'), ...range }),
  z.object({ action: z.literal('unblock'), id: uuid, day: date }),
  z.object({ action: z.literal('cancel'), id: uuid }),
  z.object({ action: z.literal('extend'), id: uuid, end: date }),
  z.object({ action: z.literal('sync') }),
  z.object({
    action: z.literal('property'),
    property: name,
    unit: name,
    room: name,
    price: z.number().positive(),
    city: name,
    address: name,
    country: z.string().length(2),
  }),
  z.object({ action: z.literal('clean'), id: uuid, value: housekeeping }),
  z.object({
    action: z.literal('reply'),
    id: uuid,
    body: z.string().trim().min(1).max(3000),
    attachment: z.url({ protocol: /^https$/ }).optional(),
    scheduled: z.iso.datetime().optional(),
  }),
  z.object({ action: z.literal('payment'), id: uuid }),
  z.object({ action: z.literal('read'), id: uuid }),
  z.object({ action: z.literal('tax'), tax: z.number().min(0).max(100), fee: z.number().min(0) }),
  z.object({ action: z.literal('markup'), id: uuid, percent: z.number().min(-99).max(999) }),
  z.object({
    action: z.literal('subscribe'),
    subscription: z.object({
      endpoint: z.url({
        protocol: /^https$/,
        hostname: /^(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|web\.push\.apple\.com)$/,
      }),
      keys: z.object({ auth: name, p256dh: z.string() }),
    }),
  }),
])
export type Change = z.infer<typeof changeSchema>
const permissions: Record<string, Change['action'][]> = {
  front_desk: ['read', 'reply', 'payment', 'book', 'extend', 'cancel', 'block', 'unblock', 'subscribe'],
  revenue_manager: ['rate', 'markup', 'sync'],
  housekeeping: ['clean'],
}
export const canChange = (role: string, action: Change['action']) =>
  role === 'owner' || role === 'admin' || permissions[role]?.includes(action) === true

export const credentials = z.object({
  user: z.string(),
  password: z.string().max(512),
  code: z.string().length(6),
})
export const mobileLogin = z.union([credentials, z.strictObject({ demo: z.literal(true) })])
export const mobileSession = z.object({ token: z.string().min(1), expires: z.number().int() })
export const pushRegistration = z.object({
  token: z
    .string()
    .max(256)
    .regex(/^(?:Exponent|Expo)PushToken\[[\w-]+\]$/),
  platform: z.enum(['ios', 'android']),
  remove: z.boolean().optional(),
})
export const workspace = z.object({
  org: z.object({
    name: z.string(),
    default_currency: z.string(),
    today: date,
    tax_percentage: z.string(),
    tourism_fee: z.string(),
    billing_status: z.string(),
  }),
  user: z.string(),
  role: z.string(),
  local: z.boolean(),
  payments: z.boolean(),
  vapid: z.string().optional(),
  units: z.array(
    z.object({
      id: uuid,
      number: z.string(),
      clean: housekeeping,
      room: z.string(),
      type: uuid,
      property: z.string(),
      city: z.string(),
      price: z.number(),
      plan: uuid,
    }),
  ),
  bookings: z.array(
    z.object({
      id: uuid,
      unit: uuid,
      start: date,
      end: date,
      guest: z.string(),
      channel: z.string(),
      status: z.enum(['confirmed', 'hold', 'blocked']),
      amount: z.number(),
      currency: z.string(),
    }),
  ),
  rates: z.array(
    z.object({
      plan: uuid,
      day: date,
      price: z.number().nullable(),
      min: z.number(),
      cta: z.boolean(),
      ctd: z.boolean(),
      stop: z.boolean(),
    }),
  ),
  messages: z.array(
    z.object({
      booking: uuid,
      body: z.string(),
      sender: z.string(),
      status: z.string(),
      sent: z.iso.datetime(),
      attachment: z.string().nullable(),
    }),
  ),
  channels: z.array(
    z.object({
      id: uuid,
      name: z.string(),
      provider: z.string(),
      status: z.string(),
      rooms: z.number(),
      markup: z.number(),
    }),
  ),
  logs: z.array(
    z.object({
      channel: uuid.nullable(),
      direction: z.string(),
      code: z.number().nullable(),
      ms: z.number().nullable(),
      stamp: z.iso.datetime(),
    }),
  ),
  health: z.object({ pending: z.number(), failed: z.number(), stamp: z.iso.datetime().nullable() }),
})
export type Workspace = z.infer<typeof workspace>
export type Unit = Workspace['units'][number]
export type Stay = Workspace['bookings'][number]
export type Rate = Workspace['rates'][number]
export type Message = Workspace['messages'][number]
export type Login = z.infer<typeof mobileLogin>
export type Session = z.infer<typeof mobileSession>
export type PushRegistration = z.infer<typeof pushRegistration>
const ok = z.object({ ok: z.literal(true) })
export const api = {
  login: { path: '/mobile/login', input: mobileLogin, output: mobileSession },
  workspace: { path: '/workspace', output: workspace },
  change: { path: '/change', input: changeSchema, output: ok },
  push: { path: '/mobile/push-token', input: pushRegistration, output: ok },
} as const
