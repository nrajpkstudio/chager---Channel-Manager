import { House, Lock } from 'lucide-react'
export type Unit = {
  id: string
  number: string
  clean: string
  room: string
  type: string
  property: string
  city: string
  price: number | null
  plan: string
}
export type Stay = {
  id: string
  guest: string
  unit: string | null
  type: string
  start: string
  end: string
  status: string
  amount: number
  paid: number
  currency: string
  channel: string
}
export type Rate = {
  plan: string
  day: string
  price: number | null
  min: number
  cta: boolean
  ctd: boolean
  stop: boolean
}
export type Message = {
  booking: string
  body: string
  sender: string
  status: string
  sent: string
  attachment?: string
}
export type Data = {
  org: {
    name: string
    default_currency: string
    today: string
    tax_percentage: string | null
    tourism_fee: string | null
    billing_status: string | null
  }
  user: string
  role: string
  local: boolean
  units: Unit[]
  bookings: Stay[]
  rates: Rate[]
  messages: Message[]
  channels: {
    id: string
    name: string
    status: string
    provider: string
    rooms: number
    markup: number
  }[]
  logs: {
    code: number | null
    ms: number | null
    stamp: string
    direction: string
    path?: string | null
    task?: string | null
  }[]
  tasks: { unit: string; reason: string; due: string }[]
  alerts: { id: string; severity: string; kind: string; message: string; stamp: string }[]
  payments: boolean
  vapid?: string
}
export type Property = {
  id: string
  name: string
  kind: string
  connected: boolean
  email: string | null
  phone: string | null
  address: string | null
  city: string | null
  region: string | null
  postal_code: string | null
  rooms: {
    id: string
    name: string
    occupancy: number
    units: number
    plans: { id: string; name: string; price: number; main: boolean }[]
  }[]
}
export type Rooms = { channex: boolean; properties: Property[] }
export type Selection = { unit: string; start: string; end: string }
export type Mode =
  | 'rate'
  | 'book'
  | 'block'
  | 'detail'
  | 'channel'
  | 'property'
  | 'settings'
  | 'logs'
  | 'connect'
  | 'room'
  | 'plan'
  | 'rates'
  | 'search'
export type Save = (input: Record<string, unknown>, close?: boolean) => Promise<boolean>
export const plus = (day: string, n: number) =>
  new Date(Date.parse(day) + n * 86400000).toISOString().slice(0, 10)
export const diff = (a: string, b: string) => Math.round((Date.parse(a) - Date.parse(b)) / 86400000)
export const fmt = (
  day: string,
  opts: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' },
) => new Date(day).toLocaleDateString('en-US', { timeZone: 'UTC', ...opts })
export const amount = (value: number | null, currency = 'USD') =>
  value === null
    ? ''
    : value.toLocaleString('en-US', {
        currency,
        style: 'currency',
        minimumFractionDigits: 0,
        maximumFractionDigits: 2,
      })
export async function api<T>(route: string, data?: unknown): Promise<T> {
  const r = await fetch(
    '/api/' + route,
    data
      ? {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-guestfrom': '1' },
          body: JSON.stringify(data),
        }
      : { cache: 'no-store' },
  )
  if (!r.ok)
    throw new Error(r.status === 401 ? 'Sign in required' : ((await r.json()).error ?? 'Request failed'))
  return r.json()
}
export function color(name: string) {
  return name === 'Airbnb'
    ? 'rose'
    : name === 'Booking.com'
      ? 'blue'
      : name === 'Blocked'
        ? 'gray'
        : 'green'
}
export function Mark({ name }: { name: string }) {
  if (name === 'Airbnb')
    return (
      <svg
        width="15"
        height="15"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.1"
      >
        <path d="M12 17C5 10 14 7 15 12C16 16 7 24 3.5 20C1 17 6 9 9 4Q12 -1 15 4C18 9 23 17 20.5 20Q17 24 12 17Z" />
      </svg>
    )
  if (name === 'Booking.com') return <b className="bookingmark">B.</b>
  return name === 'Blocked' ? <Lock size={13} /> : <House size={14} />
}
export function Badge({ name }: { name: string }) {
  return (
    <span className={'badge ' + color(name)}>
      <Mark name={name} />
      {name}
    </span>
  )
}
