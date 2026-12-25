import { z } from 'zod'
export const housekeeping = z.enum(['clean', 'dirty', 'inspecting'])
const date = z.iso.date(),
  uuid = z.uuid(),
  name = z.string().trim().min(1).max(120)
const range = { unit: uuid, start: date, end: date }
export const roles = [
  'owner',
  'admin',
  'front_desk',
  'revenue_manager',
  'housekeeping',
  'property_owner',
] as const
export const role = z.enum(roles)
const guests = {
  adults: z.number().int().min(1).max(50).optional(),
  children: z.number().int().min(0).max(50).optional(),
}
// Managers may knowingly break a rate restriction. Nothing can override a room that is occupied.
const override = z.boolean().optional()
export const timezone = z.string().refine((zone) => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone })
    return true
  } catch {
    return false
  }
})
const price = z.number().min(0).max(10000000),
  nights = z.number().int().min(1).max(365)
/** One row of a price edit. Anything left out keeps the value it had. */
export const rateLine = z
  .object({
    plan: uuid,
    start: date,
    end: date,
    price: price.optional(),
    min: nights.optional(),
    max: nights.optional(),
    cta: z.boolean().optional(),
    ctd: z.boolean().optional(),
    stop: z.boolean().optional(),
  })
  .refine(
    (l) => [l.price, l.min, l.max, l.cta, l.ctd, l.stop].some((v) => v !== undefined),
    'Nothing to change',
  )
  .refine((l) => l.min === undefined || l.max === undefined || l.min <= l.max, 'Check the stay length')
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
  z.object({ action: z.literal('rates'), lines: z.array(rateLine).min(1).max(100) }),
  z.object({
    action: z.literal('book'),
    ...range,
    ...guests,
    guest: name,
    email: z.email().optional(),
    hold: z.number().int().min(5).max(10080).optional(),
    override,
  }),
  z.object({ action: z.literal('confirm'), id: uuid }),
  z.object({ action: z.literal('move'), id: uuid, unit: uuid, override }),
  z.object({ action: z.literal('no_show'), id: uuid }),
  // Further rooms of the same type may be blocked with it, whichever are free.
  z.object({ action: z.literal('block'), ...range, rooms: z.number().int().min(1).max(100).optional() }),
  z.object({ action: z.literal('unblock'), id: uuid, day: date }),
  z.object({ action: z.literal('cancel'), id: uuid }),
  z.object({ action: z.literal('extend'), id: uuid, end: date, override }),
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
    timezone: timezone.optional(),
  }),
  z.object({
    action: z.literal('property_settings'),
    id: uuid,
    property: name.optional(),
    timezone: timezone.nullable().optional(),
    tax: z.number().min(0).max(100).nullable().optional(),
    fee: z.number().min(0).max(100000).nullable().optional(),
    kind: z.enum(['hotel', 'apartment']).optional(),
    email: z.email().max(254).optional(),
    phone: z.string().trim().min(5).max(32).optional(),
    address: name.optional(),
    city: name.optional(),
    region: name.optional(),
    postal_code: z.string().trim().min(1).max(32).optional(),
  }),
  z.object({
    action: z.literal('unit_type_add'),
    property: uuid,
    room: name,
    units: z.array(name).min(1).max(100),
    price: z.number().positive().max(10000000),
    max_occupancy: z.number().int().min(1).max(50),
  }),
  z.object({
    action: z.literal('plan_add'),
    type: uuid,
    plan: name,
    price: z.number().positive().max(10000000),
  }),
  z.object({
    action: z.literal('plan_update'),
    id: uuid,
    plan: name.optional(),
    price: z.number().positive().max(10000000).optional(),
  }),
  z.object({
    action: z.literal('unit_add'),
    type: uuid,
    units: z.array(name).min(1).max(100),
  }),
  z.object({
    action: z.literal('unit_update'),
    id: uuid,
    unit: name.optional(),
    status: z.enum(['active', 'maintenance', 'archived']).optional(),
    housekeeper: name.nullable().optional(),
  }),
  z.object({
    action: z.literal('unit_type_update'),
    id: uuid,
    room: name.optional(),
    max_occupancy: z.number().int().min(1).max(50).optional(),
    base_occupancy: z.number().int().min(1).max(50).optional(),
  }),
  z.object({
    action: z.literal('rule_add'),
    kind: z.enum(['season', 'maintenance']),
    name,
    rrule: z.string().min(1).max(300),
    start: date,
    nights: z.number().int().min(1).max(90),
    unit: uuid,
    price: z.number().min(0).max(10000000).optional(),
    min: z.number().int().min(1).max(365).optional(),
  }),
  z.object({ action: z.literal('rule_remove'), id: uuid }),
  z.object({ action: z.literal('alert_ack'), id: uuid }),
  z.object({ action: z.literal('delivery_retry'), id: uuid }),
  z.object({ action: z.literal('delivery_quarantine'), id: uuid }),
  z.object({ action: z.literal('webhook_retry'), id: uuid }),
  z.object({ action: z.literal('webhook_quarantine'), id: uuid }),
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
  front_desk: [
    'read',
    'reply',
    'payment',
    'book',
    'confirm',
    'move',
    'no_show',
    'extend',
    'cancel',
    'block',
    'unblock',
    'subscribe',
    'alert_ack',
  ],
  revenue_manager: [
    'rate',
    'rates',
    'plan_add',
    'plan_update',
    'markup',
    'sync',
    'delivery_retry',
    'rule_add',
    'rule_remove',
  ],
  housekeeping: ['clean'],
}
export const canChange = (role: string, action: Change['action']) =>
  role === 'owner' || role === 'admin' || permissions[role]?.includes(action) === true

export const credentials = z.object({
  user: z.string(),
  password: z.string().max(512),
  code: z.string().length(6),
})
// A workspace keeps one currency for good. Those with three decimals are not supported.
export const currencies = [
  ...['AED', 'ARS', 'AUD', 'BGN', 'BRL', 'CAD', 'CHF', 'CLP', 'CNY', 'COP', 'CRC', 'CZK', 'DKK'],
  ...['EGP', 'EUR', 'GBP', 'GEL', 'GHS', 'HKD', 'HUF', 'IDR', 'ILS', 'INR', 'ISK', 'JPY', 'KES'],
  ...['KRW', 'LKR', 'MAD', 'MUR', 'MXN', 'MYR', 'NGN', 'NOK', 'NPR', 'NZD', 'PEN', 'PHP', 'PKR'],
  ...['PLN', 'QAR', 'RON', 'SAR', 'SEK', 'SGD', 'THB', 'TRY', 'TWD', 'TZS', 'UAH', 'USD', 'VND', 'ZAR'],
]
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
    tax_percentage: z.string().nullable(),
    tourism_fee: z.string().nullable(),
    billing_status: z.string().nullable(),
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
      price: z.number().nullable(),
      plan: uuid,
    }),
  ),
  bookings: z.array(
    z.object({
      id: uuid,
      // An overbooked stay has no room yet.
      unit: uuid.nullable(),
      type: uuid,
      start: date,
      end: date,
      guest: z.string(),
      channel: z.string(),
      status: z.enum(['confirmed', 'hold', 'blocked', 'overbooked']),
      amount: z.number(),
      paid: z.number(),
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
      path: z.string().nullish(),
      task: z.string().nullish(),
      stamp: z.iso.datetime(),
    }),
  ),
  health: z.object({ pending: z.number(), failed: z.number(), stamp: z.iso.datetime().nullable() }),
  tasks: z.array(z.object({ unit: uuid, reason: z.enum(['assigned', 'turnover']), due: date })),
  alerts: z.array(
    z.object({
      id: uuid,
      severity: z.enum(['high', 'normal']),
      kind: z.string(),
      message: z.string(),
      stamp: z.iso.datetime(),
    }),
  ),
})
export type Workspace = z.infer<typeof workspace>
export type Unit = Workspace['units'][number]
export type Stay = Workspace['bookings'][number]
export type Rate = Workspace['rates'][number]
export type Message = Workspace['messages'][number]
export type Login = z.infer<typeof credentials>
export type Session = z.infer<typeof mobileSession>
export type PushRegistration = z.infer<typeof pushRegistration>
const ok = z.object({ ok: z.literal(true) })
export const api = {
  login: { path: '/mobile/login', input: credentials, output: mobileSession },
  signup: {
    path: '/signup',
    input: z.object({
      business: z.string().trim().min(1).max(80),
      email: z.string().trim().max(254).pipe(z.email()),
      currency: z.enum(currencies),
      timezone: z.string().max(64).optional(),
    }),
    output: z.object({ open: z.boolean(), url: z.url(), reset: z.url().nullable() }),
  },
  workspace: { path: '/workspace', output: workspace },
  change: { path: '/change', input: changeSchema, output: ok },
  push: { path: '/mobile/push-token', input: pushRegistration, output: ok },
  logout: { path: '/logout', output: ok },
} as const
