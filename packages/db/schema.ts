import {
  pgTable,
  uuid,
  text,
  numeric,
  integer,
  boolean,
  date,
  timestamp,
  jsonb,
  customType,
  unique,
  primaryKey,
} from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
const id = () => uuid().primaryKey().defaultRandom()
const created = () => timestamp({ withTimezone: true }).defaultNow().notNull()
const money = () => numeric({ precision: 12, scale: 2 })
const range = customType<{ data: string }>({ dataType: () => 'daterange' })
const tenant = () =>
  uuid()
    .notNull()
    .default(sql`current_setting('app.current_org_id')::uuid`)
const base = () => ({ id: id(), organization_id: tenant(), created_at: created() })
export const organizations = pgTable('organizations', {
  ...base(),
  name: text().notNull(),
  slug: text().notNull().unique(),
  stripe_customer_id: text().unique(),
  billing_status: text().default('trialing').notNull(),
  default_currency: text().default('USD').notNull(),
  timezone: text().default('UTC').notNull(),
  tax_percentage: money().default('0').notNull(),
  tourism_fee: money().default('0').notNull(),
})
export const members = pgTable(
  'organization_members',
  { ...base(), user_id: text().notNull(), role: text().notNull() },
  (t) => [unique().on(t.organization_id, t.user_id)],
)
export const properties = pgTable('properties', {
  ...base(),
  name: text().notNull(),
  city: text().notNull(),
  country_code: text().notNull(),
  address: text().notNull(),
  latitude: numeric(),
  longitude: numeric(),
  tourism_license_number: text(),
  license_expiry_date: date(),
  check_in_time: text().default('15:00'),
  check_out_time: text().default('11:00'),
  photos: jsonb().default([]),
  amenities: jsonb().default([]),
  house_rules: text(),
})
export const types = pgTable('unit_types', {
  ...base(),
  property_id: uuid().notNull(),
  name: text().notNull(),
  max_occupancy: integer().default(2).notNull(),
  base_occupancy: integer().default(2),
  bedrooms: integer().default(1),
  bathrooms: numeric().default('1'),
})
export const units = pgTable(
  'units',
  {
    ...base(),
    unit_type_id: uuid().notNull(),
    unit_number: text().notNull(),
    status: text().default('active').notNull(),
    housekeeping_status: text().default('clean').notNull(),
  },
  (t) => [unique().on(t.unit_type_id, t.unit_number)],
)
export const plans = pgTable('rate_plans', {
  ...base(),
  unit_type_id: uuid().notNull(),
  name: text().notNull(),
  base_price: money().notNull().default('150'),
  parent_rate_plan_id: uuid(),
  derivation_type: text(),
  derivation_value: money(),
  cancellation_policy: text().default('flexible'),
  is_default: boolean().default(false).notNull(),
})
export const overrides = pgTable(
  'daily_rate_overrides',
  {
    organization_id: tenant(),
    rate_plan_id: uuid().notNull(),
    stay_date: date().notNull(),
    price: money(),
    min_stay: integer().default(1).notNull(),
    max_stay: integer().default(365).notNull(),
    closed_to_arrival: boolean().default(false),
    closed_to_departure: boolean().default(false),
    stop_sell: boolean().default(false),
    extra_guest_fee: money().default('0'),
    updated_at: created(),
  },
  (t) => [primaryKey({ columns: [t.rate_plan_id, t.stay_date] })],
)
export const reservations = pgTable(
  'reservations',
  {
    ...base(),
    property_id: uuid().notNull(),
    unit_type_id: uuid().notNull(),
    assigned_unit_id: uuid().notNull(),
    rate_plan_id: uuid(),
    channel_code: text().notNull(),
    external_reservation_id: text(),
    status: text().notNull(),
    stay_range: range().notNull(),
    guest_first_name: text().notNull(),
    guest_last_name: text().default('').notNull(),
    guest_email: text(),
    guest_phone: text(),
    adults: integer().default(1).notNull(),
    children: integer().default(0).notNull(),
    total_amount: money().notNull(),
    currency: text().default('USD').notNull(),
    raw_ota_payload: jsonb(),
    updated_at: created(),
  },
  (t) => [unique().on(t.organization_id, t.channel_code, t.external_reservation_id)],
)
export const channels = pgTable(
  'channel_connections',
  {
    ...base(),
    provider_code: text().notNull(),
    channel_code: text().notNull(),
    encrypted_credentials: jsonb().notNull(),
    kms_key_id: text().notNull(),
    status: text().default('active').notNull(),
    last_error: text(),
  },
  (t) => [unique().on(t.organization_id, t.channel_code)],
)
export const mappings = pgTable(
  'channel_mappings',
  {
    ...base(),
    channel_connection_id: uuid().notNull(),
    unit_type_id: uuid().notNull(),
    rate_plan_id: uuid().notNull(),
    external_property_id: text().notNull(),
    external_room_id: text().notNull(),
    external_rate_id: text().notNull(),
    markup_percentage: money().default('0').notNull(),
    fixed_fee_addition: money().default('0').notNull(),
    sync_enabled: boolean().default(true),
  },
  (t) => [unique().on(t.channel_connection_id, t.unit_type_id, t.rate_plan_id)],
)
export const outbox = pgTable('ari_outbox', {
  ...base(),
  unit_type_id: uuid().notNull(),
  rate_plan_id: uuid(),
  start_date: date().notNull(),
  end_date: date().notNull(),
  reason: text().notNull(),
  status: text().default('pending').notNull(),
  processed_at: timestamp({ withTimezone: true }),
  job_id: text(),
})
export const inbox = pgTable(
  'webhook_inbox',
  {
    ...base(),
    provider_code: text().notNull(),
    event_type: text().notNull(),
    external_event_id: text().notNull(),
    attempts: integer().default(0).notNull(),
    retry_at: created(),
    headers: jsonb().notNull(),
    payload: jsonb().notNull(),
    status: text().default('received').notNull(),
    error_message: text(),
    processed_at: timestamp({ withTimezone: true }),
  },
  (t) => [unique().on(t.organization_id, t.provider_code, t.external_event_id)],
)
export const logs = pgTable('sync_audit_logs', {
  ...base(),
  channel_connection_id: uuid(),
  direction: text().notNull(),
  request_payload: jsonb(),
  response_payload: jsonb(),
  http_status: integer(),
  latency_ms: integer(),
})
export const audit = pgTable('audit_events', {
  ...base(),
  actor: text().notNull(),
  action: text().notNull(),
  detail: jsonb(),
})
export const messages = pgTable(
  'messages',
  {
    ...base(),
    reservation_id: uuid().notNull(),
    thread_id: text().notNull(),
    message_id: text().notNull(),
    body: text().notNull(),
    sender: text().notNull(),
    attachment: text(),
    attempts: integer().default(0).notNull(),
    scheduled_at: created(),
    status: text().notNull(),
  },
  (t) => [unique().on(t.organization_id, t.message_id)],
)
export const subscriptions = pgTable(
  'subscriptions',
  { ...base(), endpoint: text().notNull(), subscription: jsonb().notNull() },
  (t) => [unique().on(t.organization_id, t.endpoint)],
)
