import { useState, type FormEvent } from 'react'
import { api, type Property } from './model'
const contact = [
  ['email', 'Contact email', 'email', 254],
  ['phone', 'Contact phone', 'tel', 32],
  ['address', 'Address', 'text', 120],
  ['postal_code', 'Postal code', 'text', 32],
  ['city', 'City', 'text', 120],
  ['region', 'State or region', 'text', 120],
] as const
/** Channels only accept a hotel with full contact details, so those come first. Signing in happens on Channex's page. */
export function ConnectChannex({ properties }: { properties: Property[] }) {
  const [picked, pick] = useState(properties[0]?.id),
    [frame, show] = useState(''),
    [busy, wait] = useState(false),
    [error, fail] = useState('')
  const property = properties.find((p) => p.id === picked)
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (busy || !property) return
    wait(true)
    fail('')
    try {
      const fields = Object.fromEntries(new FormData(e.currentTarget))
      await api('change', { action: 'property_settings', id: property.id, ...fields })
      show((await api<{ url: string }>('channex/open', { property: property.id })).url)
    } catch (e) {
      fail((e as Error).message)
    } finally {
      wait(false)
    }
  }
  if (!property) return <p>Add a property and a room first.</p>
  if (frame)
    return (
      <>
        <p>
          Choose a channel, sign in to it, and match its rooms to yours. When you activate it, prices and
          rooms are kept up to date from here.
        </p>
        <iframe src={frame} title={'Channels of ' + property.name} referrerPolicy="no-referrer" />
      </>
    )
  return (
    <form key={property.id} onSubmit={submit}>
      <p>Connect Booking.com, Airbnb and other channels. They ask for these details of your property.</p>
      {properties.length > 1 && (
        <label>
          Property
          <select value={property.id} onChange={(e) => pick(e.target.value)}>
            {properties.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
      )}
      <label>
        Type of property
        <select name="kind" defaultValue={property.kind}>
          <option value="hotel">Hotel, hostel or guest house</option>
          <option value="apartment">Holiday home or apartment</option>
        </select>
      </label>
      <div className="fields">
        {contact.map(([key, label, type, length]) => (
          <label key={key}>
            {label}
            <input
              name={key}
              type={type}
              maxLength={length}
              minLength={key === 'phone' ? 5 : 1}
              required
              defaultValue={property[key] ?? ''}
            />
          </label>
        ))}
      </div>
      {error && <p role="alert">{error}</p>}
      <button className="primary" disabled={busy}>
        {busy ? 'Preparing your rooms and rates…' : 'Continue to channels'}
      </button>
    </form>
  )
}
