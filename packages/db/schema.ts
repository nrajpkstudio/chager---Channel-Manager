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
  bigint,
  unique,
  primaryKey,
} from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
const id = () => uuid().primaryKey().defaultRandom()
const created = () => timestamp({ withTimezone: true }).defaultNow().notNull()
const moment = () => timestamp({ withTimezone: true })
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
  seat_limit: integer(),
  billing_updated_at: moment(),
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
  timezone: text(),
  tax_percentage: money(),
  tourism_fee: money(),
  kind: text().default('hotel').notNull(),
  email: text(),
  phone: text(),
  postal_code: text(),
  region: text(),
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
    assigned_housekeeper: text(),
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
    rule_id: uuid(),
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
    assigned_unit_id: uuid(),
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
    hold_expires_at: moment(),
    amount_paid: money().default('0').notNull(),
    ota_revision: bigint({ mode: 'number' }),
    ota_updated_at: moment(),
    rule_id: uuid(),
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
export const channexLinks = pgTable(
  'channex_links',
  {
    organization_id: tenant(),
    kind: text().notNull(),
    local_id: uuid().notNull(),
    remote_id: text().notNull(),
    sent: text().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organization_id, t.kind, t.local_id] }),
    unique().on(t.kind, t.remote_id),
  ],
)
export const outbox = pgTable('ari_outbox', {
  ...base(),
  unit_type_id: uuid().notNull(),
  rate_plan_id: uuid(),
  start_date: date().notNull(),
  end_date: date().notNull(),
  reason: text().notNull(),
  status: text().default('pending').notNull(),
  processed_at: moment(),
  job_id: text(),
  target_delivery: uuid(),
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
    processed_at: moment(),
    claimed_at: moment(),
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
  correlation_id: uuid(),
  retry_count: integer().default(0).notNull(),
  method: text(),
  path: text(),
  delivery_id: uuid(),
})
export const audit = pgTable('audit_events', {
  ...base(),
  actor: text().notNull(),
  action: text().notNull(),
  detail: jsonb(),
  ip: text(),
  user_agent: text(),
  target_id: text(),
  before: jsonb(),
  after: jsonb(),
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
    claimed_at: moment(),
  },
  (t) => [unique().on(t.organization_id, t.message_id)],
)
export const subscriptions = pgTable(
  'subscriptions',
  { ...base(), endpoint: text().notNull(), subscription: jsonb().notNull(), user_id: text() },
  (t) => [unique().on(t.organization_id, t.endpoint)],
)
export const memberProperties = pgTable(
  'member_properties',
  { organization_id: tenant(), user_id: text().notNull(), property_id: uuid().notNull() },
  (t) => [primaryKey({ columns: [t.organization_id, t.user_id, t.property_id] })],
)
export const invites = pgTable('member_invites', {
  ...base(),
  user_id: text().notNull(),
  role: text().notNull(),
  properties: uuid().array().notNull(),
  token_hash: text().notNull().unique(),
  otp: jsonb(),
  invited_by: text().notNull(),
  expires_at: moment().notNull(),
  accepted_at: moment(),
})
export const memberCredentials = pgTable(
  'member_credentials',
  {
    organization_id: tenant(),
    user_id: text().notNull().unique(),
    salt: text().notNull(),
    hash: text().notNull(),
    otp: jsonb().notNull(),
  },
  (t) => [primaryKey({ columns: [t.organization_id, t.user_id] })],
)
export const deliveries = pgTable('ari_deliveries', {
  ...base(),
  updated_at: created(),
  job_id: text().notNull(),
  unit_type_id: uuid().notNull(),
  start_date: date().notNull(),
  end_date: date().notNull(),
  channel_connection_id: uuid(),
  external_room_id: text(),
  external_rate_id: text(),
  status: text().notNull(),
  attempts: integer().default(0).notNull(),
  http_status: integer(),
  last_error: text(),
  resolved_at: moment(),
})
export const alerts = pgTable('staff_alerts', {
  ...base(),
  severity: text().notNull(),
  kind: text().notNull(),
  message: text().notNull(),
  subject: text(),
  acknowledged_at: moment(),
  acknowledged_by: text(),
})
export const drift = pgTable('drift_reports', {
  ...base(),
  run_id: uuid().notNull(),
  channel_connection_id: uuid().notNull(),
  kind: text().notNull(),
  subject: text().notNull(),
  day: date(),
  local: jsonb(),
  remote: jsonb(),
})
export const payments = pgTable(
  'payments',
  {
    ...base(),
    updated_at: created(),
    reservation_id: uuid().notNull(),
    session_id: text().notNull(),
    payment_intent: text(),
    amount: money().notNull(),
    refunded: money().default('0').notNull(),
    currency: text().notNull(),
    status: text().default('open').notNull(),
  },
  (t) => [unique().on(t.organization_id, t.session_id)],
)
export const rules = pgTable('recurring_rules', {
  ...base(),
  kind: text().notNull(),
  name: text().notNull(),
  rrule: text().notNull(),
  start_date: date().notNull(),
  nights: integer().notNull(),
  unit_id: uuid(),
  rate_plan_id: uuid(),
  price: money(),
  min_stay: integer().default(1).notNull(),
  active: boolean().default(true).notNull(),
  materialized_until: date(),
})
