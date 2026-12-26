import { useState, type FormEvent } from 'react'
import { BedDouble, Building2, ChevronRight, Plus, X } from 'lucide-react'
import { amount, plus, type Data, type Property, type Save } from './model'
/** What a room or rate form is open for. Without a room it adds one, without a rate it adds one to the room. */
export type Editing = { property: string; room?: string; plan?: string }
const find = (properties: Property[], { property, room, plan }: Editing) => {
  const p = properties.find((p) => p.id === property)
  const r = p?.rooms.find((r) => r.id === room)
  return { property: p, room: r, plan: r?.plans.find((n) => n.id === plan) }
}
const split = (text: string) =>
  text
    .split(/[,\n]/)
    .map((n) => n.trim())
    .filter(Boolean)
type Panel = {
  data: Data
  properties: Property[]
  edit: (mode: 'room' | 'plan', target: Editing) => void
}
/** Each property with its room types and the rates sold for them. */
export function RoomsPanel({ data, properties, edit }: Panel) {
  const owner = ['owner', 'admin'].includes(data.role)
  return (
    <div className="cards">
      {properties.map((p) => (
        <section key={p.id} className="panel">
          <h3 className="flex">
            <Building2 />
            {p.name}
          </h3>
          {p.rooms.map((r) => {
            const units = data.units.filter((u) => u.type === r.id).map((u) => u.number)
            const about = (
              <span>
                <b>{r.name}</b>
                <small>
                  {units.length} {units.length === 1 ? 'unit' : 'units'} · up to {r.occupancy}{' '}
                  {r.occupancy === 1 ? 'guest' : 'guests'}
                </small>
                <small>{units.join(', ')}</small>
              </span>
            )
            return (
              <div className="roomtype" key={r.id}>
                {owner ? (
                  <button className="list" onClick={() => edit('room', { property: p.id, room: r.id })}>
                    {about}
                    <ChevronRight />
                  </button>
                ) : (
                  <div className="list">{about}</div>
                )}
                {r.plans.map((n) => (
                  <button
                    className="list"
                    key={n.id}
                    onClick={() => edit('plan', { property: p.id, room: r.id, plan: n.id })}
                  >
                    <span>
                      {n.name}
                      {n.main && r.plans.length > 1 && <small>Main rate</small>}
                    </span>
                    {amount(n.price, data.org.default_currency)}
                    <ChevronRight />
                  </button>
                ))}
                <button onClick={() => edit('plan', { property: p.id, room: r.id })}>
                  <Plus />
                  Add a rate
                </button>
              </div>
            )
          })}
          {owner && (
            <button className="outline" onClick={() => edit('room', { property: p.id })}>
              <BedDouble />
              Add room type
            </button>
          )}
        </section>
      ))}
    </div>
  )
}
type Form = { properties: Property[]; target: Editing; currency: string; save: Save; busy: boolean }
export function RoomForm({ properties, target, currency, save, busy }: Form) {
  const { property, room } = find(properties, target)
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const f = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>
    const units = split(f.units)
    if (!room) {
      await save({
        action: 'unit_type_add',
        property: target.property,
        room: f.room,
        units,
        price: Number(f.price),
        max_occupancy: Number(f.guests),
      })
      return
    }
    const done = await save(
      { action: 'unit_type_update', id: room.id, room: f.room, max_occupancy: Number(f.guests) },
      !units.length,
    )
    if (done && units.length) await save({ action: 'unit_add', type: room.id, units })
  }
  return (
    <form onSubmit={submit}>
      <p>{property?.name}</p>
      <label>
        Room type
        <input
          name="room"
          required
          maxLength={120}
          placeholder="Double Room"
          defaultValue={room?.name}
        />
      </label>
      <label>
        Most guests per room
        <input
          name="guests"
          type="number"
          min="1"
          max="50"
          required
          defaultValue={room?.occupancy ?? 2}
        />
      </label>
      <label>
        {room ? 'Add more units' : 'Units'}
        <input name="units" required={!room} placeholder="101, 102, 103" />
        <small>One name or number for each room, separated by commas.</small>
      </label>
      {!room && (
        <label>
          Nightly rate ({currency})
          <input name="price" type="number" step=".01" min=".01" required />
        </label>
      )}
      <button className="primary" disabled={busy}>
        {room ? 'Save room type' : 'Add room type'}
      </button>
    </form>
  )
}
export function PlanForm({ properties, target, currency, save, busy }: Form) {
  const { property, room, plan } = find(properties, target)
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const f = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>
    const price = Number(f.price)
    void save(
      plan
        ? {
            action: 'plan_update',
            id: plan.id,
            plan: f.plan,
            // An unchanged price is left out, so a new name alone sends nothing to the channels.
            ...(price === plan.price ? {} : { price }),
          }
        : { action: 'plan_add', type: room?.id, plan: f.plan, price },
    )
  }
  return (
    <form onSubmit={submit}>
      <p>
        {property?.name} · {room?.name}
      </p>
      <label>
        Name of the rate
        <input
          name="plan"
          required
          maxLength={120}
          placeholder="Bed & Breakfast"
          defaultValue={plan?.name}
        />
      </label>
      <label>
        Nightly rate ({currency})
        <input name="price" type="number" step=".01" min=".01" required defaultValue={plan?.price} />
        <small>Used on every night you have not given its own price.</small>
      </label>
      <button className="primary" disabled={busy}>
        {plan ? 'Save rate' : 'Add rate'}
      </button>
    </form>
  )
}
const choices = [
  ['cta', 'Arrivals', 'Allowed', 'Closed'],
  ['ctd', 'Departures', 'Allowed', 'Closed'],
  ['stop', 'Selling', 'Open', 'Stopped'],
] as const
const numbers = [
  ['price', 'Nightly rate'],
  ['min', 'Shortest stay (nights)'],
  ['max', 'Longest stay (nights)'],
] as const
/** Several changes for several rates, saved and sent together. */
export function BulkForm({
  data,
  properties,
  save,
  busy,
}: {
  data: Data
  properties: Property[]
  save: Save
  busy: boolean
}) {
  const [lines, set] = useState([0]),
    [first, start] = useState<Record<number, string>>({}),
    [error, fail] = useState('')
  const today = data.org.today
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const fields = new FormData(e.currentTarget)
    const changes: Record<string, unknown>[] = []
    for (const n of lines) {
      const read = (key: string) => String(fields.get(key + n) ?? '')
      const change: Record<string, unknown> = {}
      for (const [key] of numbers) if (read(key)) change[key] = Number(read(key))
      for (const [key] of choices) if (read(key)) change[key] = read(key) === 'yes'
      if (!Object.keys(change).length) return fail('Fill in at least one change for every rate')
      changes.push({
        plan: read('plan'),
        start: read('start'),
        end: plus(read('last'), 1),
        ...change,
      })
    }
    fail('')
    void save({ action: 'rates', lines: changes })
  }
  return (
    <form onSubmit={submit}>
      <p>Anything you leave empty stays as it is.</p>
      {lines.map((n, i) => (
        <fieldset key={n}>
          <legend className="flex">
            Change {i + 1}
            {lines.length > 1 && (
              <button
                type="button"
                aria-label={'Remove change ' + (i + 1)}
                onClick={() => set(lines.filter((l) => l !== n))}
              >
                <X />
              </button>
            )}
          </legend>
          <label>
            Rate
            <select name={'plan' + n} required defaultValue="">
              <option value="">Choose a room and rate</option>
              {properties.map((p) => (
                <optgroup key={p.id} label={p.name}>
                  {p.rooms.flatMap((r) =>
                    r.plans.map((plan) => (
                      <option key={plan.id} value={plan.id}>
                        {r.name} · {plan.name}
                      </option>
                    )),
                  )}
                </optgroup>
              ))}
            </select>
          </label>
          <div className="fields">
            <label>
              First night
              <input
                type="date"
                name={'start' + n}
                min={today}
                required
                onChange={(e) => start({ ...first, [n]: e.target.value })}
              />
            </label>
            <label>
              Last night
              <input type="date" name={'last' + n} min={first[n] || today} required />
            </label>
            {numbers.map(([key, label]) => (
              <label key={key}>
                {label}
                {key === 'price' && ` (${data.org.default_currency})`}
                <input
                  type="number"
                  name={key + n}
                  step={key === 'price' ? '.01' : '1'}
                  min={key === 'price' ? '.01' : '1'}
                  max={key === 'price' ? undefined : '365'}
                  placeholder="No change"
                />
              </label>
            ))}
            {choices.map(([key, label, no, yes]) => (
              <label key={key}>
                {label}
                <select name={key + n} defaultValue="">
                  <option value="">No change</option>
                  <option value="no">{no}</option>
                  <option value="yes">{yes}</option>
                </select>
              </label>
            ))}
          </div>
        </fieldset>
      ))}
      <button type="button" className="outline" onClick={() => set([...lines, Math.max(...lines) + 1])}>
        <Plus />
        Add another change
      </button>
      {error && <p role="alert">{error}</p>}
      <button className="primary" disabled={busy}>
        Save changes
      </button>
    </form>
  )
}
