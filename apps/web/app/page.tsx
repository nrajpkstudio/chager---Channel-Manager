'use client'
import { useEffect, useState, useRef, type FormEvent } from 'react'
import {
  CalendarDays,
  MessagesSquare,
  BookOpen,
  Building2,
  Network,
  Search,
  Settings2,
  Plus,
  X,
  RefreshCw,
  ArrowUpRight,
  ChevronRight,
  Check,
  LogOut,
  Menu,
  Bell,
} from 'lucide-react'
import { Calendar } from './calendar'
import { Inbox } from './inbox'
import { Connect } from './connect'
import { BulkForm, PlanForm, RoomForm, RoomsPanel, type Editing } from './rates'
import { TeamPanel } from './team'
import { EntryLinks } from './entry-links'
import {
  api,
  amount,
  Badge,
  plus,
  fmt,
  diff,
  type Mode,
  type Data,
  type Rooms,
  type Selection,
  type Stay,
} from './model'
const nav = ['Calendar', 'Inbox', 'Reservations', 'Properties & Rates', 'Channels']
const icons = [CalendarDays, MessagesSquare, BookOpen, Building2, Network]
const titles = {
  book: 'New booking',
  block: 'Block dates',
  rate: 'Edit rates',
  connect: 'Connect a channel',
  channel: 'Channel settings',
  logs: 'Sync inspector',
  settings: 'Settings',
  detail: 'Reservation',
  search: 'Jump to…',
  property: 'Add property',
  room: 'Room type',
  plan: 'Rate',
  rates: 'Change prices',
}
const initial = { unit: '', start: '', end: '' }
export default function Page() {
  const [data, set] = useState<Data>(),
    [view, go] = useState(0),
    [mode, open] = useState<Mode>(),
    [range, choose] = useState<Selection>(initial),
    [stay, inspect] = useState<Stay>(),
    [channel, configure] = useState(''),
    [rooms, arrange] = useState<Rooms>(),
    [editing, edit] = useState<Editing>({ property: '' }),
    [query, search] = useState(''),
    [jump, jumpTo] = useState(''),
    [error, fail] = useState(''),
    [busy, wait] = useState(false),
    [toast, notice] = useState(''),
    [menu, toggle] = useState(false),
    [filter, filterBy] = useState('All'),
    [sync, status] = useState({ pending: 0, failed: 0, stamp: '' })
  const last = useRef('')
  async function load() {
    try {
      set(await api<Data>('workspace'))
      fail('')
    } catch (e) {
      fail((e as Error).message)
    }
  }
  useEffect(() => {
    void load()
    if ('serviceWorker' in navigator)
      navigator.serviceWorker.register('/sw.js').catch(() => notice('Notifications unavailable'))
  }, [])
  const ready = !!data
  useEffect(() => {
    if (!ready) return
    const events = new EventSource('/api/events')
    events.onmessage = (e) => {
      const s = JSON.parse(e.data)
      status(s)
      if (last.current && last.current !== e.data) void load()
      last.current = e.data
    }
    events.onerror = () => status((s) => ({ ...s, stamp: '' }))
    return () => events.close()
  }, [ready])
  const needsRooms = data !== undefined && (view >= 3 || mode === 'connect')
  const mayPrice = ['owner', 'admin', 'revenue_manager'].includes(data?.role ?? '')
  useEffect(() => {
    if (needsRooms && mayPrice)
      api<Rooms>('rooms')
        .then(arrange)
        .catch((e: Error) => fail(e.message))
  }, [needsRooms, mayPrice, data])
  useEffect(() => {
    if (toast) {
      const t = setTimeout(() => notice(''), 3000)
      return () => clearTimeout(t)
    }
  }, [toast])
  function close() {
    open(undefined)
    fail('')
    search('')
  }
  function change(v: number) {
    go(v)
    close()
    toggle(false)
    filterBy('All')
  }
  function select(s: Selection, m: Mode) {
    choose(s)
    open(m)
  }
  function show(b: Stay) {
    inspect(b)
    open('detail')
  }
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (e.key === 'Escape') close()
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        search('')
        open('search')
      }
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [])
  async function save(fields: Record<string, unknown>, dismiss = true) {
    if (busy) return false
    wait(true)
    fail('')
    const prev = data
    if (data && fields.action === 'rate') {
      const plan = data.units.find((u) => u.id === fields.unit)?.plan
      if (plan) {
        const start = String(fields.start),
          end = String(fields.end)
        const optimistic = Array.from({ length: Math.min(730, diff(end, start)) }, (_, i) => ({
          plan,
          day: plus(start, i),
          price: Number(fields.price),
          min: Number(fields.min),
          cta: !!fields.cta,
          ctd: !!fields.ctd,
          stop: !!fields.stop,
        }))
        set({ ...data, rates: [...data.rates, ...optimistic] })
      }
    }
    try {
      await api('change', fields)
      // Close onto fresh data, so a quick second click cannot act on what was just changed.
      await load()
      if (dismiss) close()
      if (fields.action !== 'read') notice(fields.action === 'sync' ? 'Sync queued' : 'Saved')
      return true
    } catch (e) {
      set(prev)
      fail((e as Error).message)
      return false
    } finally {
      wait(false)
    }
  }
  if (!data)
    return (
      <main>
        {error === 'Sign in required' ? (
          <form
            className="panel login"
            onSubmit={async (e) => {
              e.preventDefault()
              try {
                await api('login', Object.fromEntries(new FormData(e.currentTarget)))
                await load()
              } catch {
                notice('Check your password and authenticator code')
              }
            }}
          >
            <h1>Guestfrom</h1>
            <input name="user" placeholder="Email or user name" autoComplete="username" required />
            <input name="password" type="password" placeholder="Password" required />
            <input name="code" placeholder="Authenticator code" required />
            <button className="primary">Sign in</button>
            <EntryLinks />
            {toast}
          </form>
        ) : error ? (
          <button onClick={load}>{error} · Retry</button>
        ) : (
          <div className="skeleton" />
        )}
      </main>
    )
  const d = data
  const unit = (id: string | null) => d.units.find((u) => u.id === id)
  const u = unit(range.unit)
  const rate = d.rates.find((r) => r.plan === u?.plan && r.day === range.start)
  const channelData = d.channels.find((c) => c.id === channel)
  const unread = new Set(d.messages.filter((m) => m.status === 'unread').map((m) => m.booking)).size
  const now = d.org.today
  const desk = ['owner', 'admin', 'front_desk'].includes(d.role)
  const newStay = () => {
    if (!d.units.length) {
      open('property')
      return
    }
    for (let i = 0; i < 366; i++) {
      const start = plus(now, i)
      const free = d.units.find(
        (u) => !d.bookings.some((b) => b.unit === u.id && b.start <= start && b.end > start),
      )
      if (free) {
        select({ unit: free.id, start, end: plus(start, 1) }, 'book')
        return
      }
    }
    notice('No vacant units in the next year')
  }
  const bookings = d.bookings.filter(
    (b) =>
      (filter === 'All' ||
        (filter === 'Arrivals' && b.start === now) ||
        (filter === 'Departures' && b.end === now) ||
        (filter === 'In house' && b.start <= now && b.end > now)) &&
      b.status !== 'blocked',
  )
  const match = (s: string) => s.toLowerCase().includes(query.toLowerCase())
  const syncText = sync.failed
    ? 'Action needed'
    : sync.pending
      ? 'Syncing…'
      : sync.stamp
        ? 'Synced'
        : 'Connecting…'
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const fields = Object.fromEntries(new FormData(e.currentTarget))
    const action = mode === 'channel' ? 'markup' : mode === 'settings' ? 'tax' : mode
    const values: Record<string, unknown> = { ...fields, action }
    for (const k of ['price', 'min', 'tax', 'fee', 'percent', 'adults', 'children', 'rooms'])
      if (k in values) values[k] = Number(values[k])
    if (mode === 'rate') for (const k of ['cta', 'ctd', 'stop']) values[k] = !!fields[k]
    if (mode === 'channel') values.id = channel
    if (!fields.email) delete values.email
    await save(values)
  }
  async function subscribe() {
    try {
      if (!d.vapid) throw Error('Push alerts are not set up yet')
      const registration = await navigator.serviceWorker.ready
      const subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: d.vapid,
      })
      await save({ action: 'subscribe', subscription })
    } catch (e) {
      fail((e as Error).message)
    }
  }
  async function signOut() {
    const registration = await navigator.serviceWorker?.getRegistration()
    const subscription = await registration?.pushManager.getSubscription()
    try {
      await api('logout', { endpoint: subscription?.endpoint })
      await subscription?.unsubscribe()
      location.reload()
    } catch (e) {
      fail((e as Error).message)
    }
  }
  if (d.role === 'housekeeping')
    return (
      <main>
        <div className="heading">
          <h1>Rooms today</h1>
          {!d.local && (
            <button onClick={signOut}>
              <LogOut />
              Sign out
            </button>
          )}
        </div>
        <div className="panel rooms">
          {d.units.map((u) => (
            <label className="list" key={u.id}>
              <span>
                {u.number} · {u.room}
                <small>{u.property}</small>
              </span>
              <select
                aria-label={'Status of room ' + u.number}
                value={u.clean}
                disabled={busy}
                onChange={(e) => save({ action: 'clean', id: u.id, value: e.target.value }, false)}
              >
                {['clean', 'dirty', 'inspecting'].map((n) => (
                  <option key={n}>{n}</option>
                ))}
              </select>
            </label>
          ))}
          {!d.units.length && <p>No rooms need attention.</p>}
        </div>
        {error && <p role="alert">{error}</p>}
      </main>
    )
  return (
    <>
      <header className="top">
        <div className="brand">
          <i />
          Guestfrom
        </div>
        <button className="mobile" aria-label="Menu" onClick={() => toggle(!menu)}>
          <Menu />
        </button>
        <nav className={menu ? 'shown' : ''}>
          {nav.map((n, i) => {
            const Icon = icons[i]
            return (
              <button key={n} className={view === i ? 'current' : ''} onClick={() => change(i)}>
                <Icon />
                {n}
                {i === 1 && unread > 0 && <b className="counter">{unread}</b>}
              </button>
            )
          })}
        </nav>
        <div className="flex tools">
          <button className="search" aria-label="Search" onClick={() => open('search')}>
            <Search />
            <kbd>⌘ K</kbd>
          </button>
          <button aria-label="Settings" onClick={() => open('settings')}>
            <Settings2 />
          </button>
          <button className="avatar" aria-label="Workspace settings" onClick={() => open('settings')}>
            {d.org.name
              .split(' ')
              .map((n) => n[0])
              .slice(0, 2)}
          </button>
        </div>
      </header>
      <main>
        <div className="heading">
          <div className="flex">
            <h1>{nav[view]}</h1>
            <button
              className={'health ' + (sync.failed ? 'bad' : sync.pending ? 'pending' : '')}
              onClick={() => {
                void load()
                open('logs')
              }}
            >
              <i className="dot" />
              {syncText}
            </button>
          </div>
          <div className="flex">
            {view === 3 && mayPrice && d.units.length > 0 && (
              <button className="outline" onClick={() => open('rates')}>
                Change prices
              </button>
            )}
            {view !== 1 && (
              <button
                className="primary"
                onClick={() =>
                  view === 4 ? open('connect') : view === 3 ? open('property') : newStay()
                }
              >
                <Plus />
                {view === 4 ? 'Connect channel' : view === 3 ? 'Add property' : 'New booking'}
              </button>
            )}
          </div>
        </div>
        {d.alerts.length > 0 && (
          <section className="panel notices" aria-label="Alerts">
            {d.alerts.map((a) => (
              <div className="list" key={a.id}>
                <span role={a.severity === 'high' ? 'alert' : undefined}>{a.message}</span>
                <button
                  className="outline"
                  disabled={busy}
                  onClick={() => save({ action: 'alert_ack', id: a.id }, false)}
                >
                  Dismiss
                </button>
              </div>
            ))}
          </section>
        )}
        {view === 0 &&
          (d.units.length ? (
            <Calendar data={d} show={show} select={select} jump={jump} />
          ) : (
            <div className="panel first">
              <h2>Welcome to {d.org.name}</h2>
              {['owner', 'admin'].includes(d.role) ? (
                <>
                  <p>Add your first property and room to open your calendar.</p>
                  <button className="primary" onClick={() => open('property')}>
                    <Plus />
                    Add your first property
                  </button>
                </>
              ) : (
                <p>There are no rooms for you to see yet. Ask an owner or admin to add them.</p>
              )}
            </div>
          ))}
        {view === 1 && <Inbox data={d} save={save} show={show} />}
        {view === 2 && (
          <>
            <div className="seg">
              {['All', 'Arrivals', 'Departures', 'In house'].map((n) => (
                <button key={n} className={filter === n ? 'chosen' : ''} onClick={() => filterBy(n)}>
                  {n}
                </button>
              ))}
            </div>
            <div className="panel records">
              {bookings.map((b) => (
                <button className="list" key={b.id} onClick={() => show(b)}>
                  <b>{b.guest}</b>
                  <span>
                    {b.status === 'overbooked'
                      ? 'Overbooked · No room'
                      : unit(b.unit)?.property + ' · ' + unit(b.unit)?.number}
                    {b.status === 'hold' && ' · Hold'}
                  </span>
                  <span>
                    {fmt(b.start)} – {fmt(b.end)}
                  </span>
                  <Badge name={b.channel} />
                  <strong>{amount(b.amount, b.currency)}</strong>
                  <ChevronRight />
                </button>
              ))}
              {!bookings.length && <p>No matching reservations.</p>}
            </div>
          </>
        )}
        {view === 3 && mayPrice && rooms && (
          <RoomsPanel
            data={d}
            properties={rooms.properties}
            edit={(form, target) => {
              edit(target)
              open(form)
            }}
          />
        )}
        {view === 3 && !mayPrice && (
          <div className="cards">
            {Array.from(new Set(d.units.map((u) => u.property))).map((n) => (
              <section key={n} className="panel">
                <h3 className="flex">
                  <Building2 />
                  {n}
                </h3>
                {d.units
                  .filter((u) => u.property === n)
                  .map((u) => (
                    <button
                      className="list"
                      key={u.id}
                      onClick={() => select({ unit: u.id, start: now, end: plus(now, 1) }, 'rate')}
                    >
                      <span>
                        {u.number} · {u.room}
                        <small>{u.clean}</small>
                      </span>
                      {amount(u.price, d.org.default_currency)}
                      <ChevronRight />
                    </button>
                  ))}
              </section>
            ))}
          </div>
        )}
        {view === 4 && (
          <div className="cards">
            {d.channels.map((c) => (
              <div className="panel" key={c.id}>
                <Badge name={c.name} />
                <h3>{c.rooms} room types</h3>
                <p>
                  {c.provider === 'mock' ? 'Sample channel' : 'Channex'} · {c.status} · {c.markup}%
                  markup
                </p>
                <button
                  className="outline"
                  onClick={() => {
                    configure(c.id)
                    open('channel')
                  }}
                >
                  Manage channel <ArrowUpRight />
                </button>
              </div>
            ))}
          </div>
        )}
      </main>
      {mode && (
        <div
          className={'overlay ' + (mode === 'search' ? 'palette' : '')}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) close()
          }}
        >
          <aside className="drawer" role="dialog" aria-label={titles[mode]}>
            <header>
              <h2>{titles[mode]}</h2>
              <button aria-label="Close" onClick={close}>
                <X />
              </button>
            </header>
            {mode === 'search' && (
              <>
                <input
                  autoFocus
                  placeholder="Find units, guests or actions…"
                  value={query}
                  onChange={(e) => search(e.target.value)}
                />
                {nav.map(
                  (n, i) =>
                    match(n) && (
                      <button key={n} className="list" onClick={() => change(i)}>
                        {n}
                        <ChevronRight />
                      </button>
                    ),
                )}
                {match('Sync channels now Airbnb Booking.com') && (
                  <button className="list" onClick={() => save({ action: 'sync' })}>
                    Sync channels now
                    <RefreshCw />
                  </button>
                )}
                {d.units
                  .filter((u) => match(u.property + u.number + u.room))
                  .map((u) => (
                    <button
                      className="list"
                      key={u.id}
                      onClick={() => {
                        change(0)
                        jumpTo(u.id)
                      }}
                    >
                      {u.property} · {u.number} {u.room}
                      <ChevronRight />
                    </button>
                  ))}
                {d.bookings
                  .filter((b) => match(b.guest))
                  .slice(0, 20)
                  .map((b) => (
                    <button className="list" key={b.id} onClick={() => show(b)}>
                      {b.guest} · {fmt(b.start)}
                      <ChevronRight />
                    </button>
                  ))}
              </>
            )}
            {['rate', 'book', 'block'].includes(mode) && (
              <>
                <div className="seg">
                  {(['rate', 'block', 'book'] as const).map((n, i) => (
                    <button key={n} className={mode === n ? 'chosen' : ''} onClick={() => open(n)}>
                      {['Set rate', 'Block dates', 'Book'][i]}
                    </button>
                  ))}
                </div>
                <form key={mode} onSubmit={submit}>
                  <label>
                    Unit
                    <select
                      name="unit"
                      value={range.unit}
                      onChange={(e) => choose({ ...range, unit: e.target.value })}
                    >
                      {d.units.map((u) => (
                        <option value={u.id} key={u.id}>
                          {u.property} · {u.number} {u.room}
                        </option>
                      ))}
                    </select>
                  </label>
                  <div className="fields">
                    <label>
                      From
                      <input
                        required
                        type="date"
                        name="start"
                        value={range.start}
                        onChange={(e) => {
                          const v = e.target.value
                          if (v)
                            choose({ ...range, start: v, end: v >= range.end ? plus(v, 1) : range.end })
                        }}
                      />
                    </label>
                    <label>
                      Until (checkout)
                      <input
                        type="date"
                        name="end"
                        min={plus(range.start, 1)}
                        value={range.end}
                        required
                        onChange={(e) => choose({ ...range, end: e.target.value })}
                      />
                    </label>
                  </div>
                  {mode === 'rate' && (
                    <div key={range.unit + range.start}>
                      <p>
                        Applies to all {u?.room} units at {u?.property}.
                      </p>
                      <div className="fields">
                        <label>
                          Nightly rate ({d.org.default_currency})
                          <input
                            required
                            type="number"
                            step=".01"
                            min="0"
                            name="price"
                            defaultValue={rate?.price ?? u?.price ?? undefined}
                          />
                        </label>
                        <label>
                          Minimum stay
                          <input
                            required
                            type="number"
                            min="1"
                            max="365"
                            name="min"
                            defaultValue={rate?.min ?? 1}
                          />
                        </label>
                      </div>
                      {(['cta', 'ctd', 'stop'] as const).map((k, i) => (
                        <label key={k} className="check">
                          <input name={k} type="checkbox" defaultChecked={rate?.[k]} />
                          {['Closed to arrival', 'Closed to departure', 'Stop sell'][i]}
                        </label>
                      ))}
                    </div>
                  )}
                  {mode === 'block' && (
                    <label key={range.unit}>
                      Number of rooms
                      <input
                        name="rooms"
                        type="number"
                        min="1"
                        max={d.units.filter((n) => n.type === u?.type).length || 1}
                        defaultValue={1}
                        required
                      />
                      <small>More than one also blocks other free {u?.room} units.</small>
                    </label>
                  )}
                  {mode === 'book' && (
                    <>
                      <label>
                        Guest name
                        <input name="guest" required />
                      </label>
                      <label>
                        Email
                        <input name="email" type="email" />
                      </label>
                      <div className="fields">
                        <label>
                          Adults
                          <input
                            name="adults"
                            type="number"
                            min="1"
                            max="50"
                            defaultValue={1}
                            required
                          />
                        </label>
                        <label>
                          Children
                          <input
                            name="children"
                            type="number"
                            min="0"
                            max="50"
                            defaultValue={0}
                            required
                          />
                        </label>
                      </div>
                    </>
                  )}
                  <button disabled={busy} className="primary">
                    {mode === 'rate'
                      ? 'Save changes'
                      : mode === 'block'
                        ? 'Block dates'
                        : 'Create booking'}
                  </button>
                </form>
              </>
            )}
            {mode === 'detail' && stay && (
              <>
                <Badge name={stay.status === 'blocked' ? 'Blocked' : stay.channel} />
                <h2>{stay.guest}</h2>
                <p>
                  {stay.unit
                    ? unit(stay.unit)?.property +
                      ' · ' +
                      unit(stay.unit)?.number +
                      ' ' +
                      unit(stay.unit)?.room
                    : 'Overbooked. Choose a free room below, or rehouse this guest.'}
                </p>
                <div className="list">
                  {fmt(stay.start)} – {fmt(stay.end)}
                  <b>{diff(stay.end, stay.start)} nights</b>
                </div>
                <div className="list">
                  Total<b>{amount(stay.amount, stay.currency)}</b>
                </div>
                {stay.paid > 0 && (
                  <div className="list">
                    Paid<b>{amount(stay.paid, stay.currency)}</b>
                  </div>
                )}
                {stay.unit && ['owner', 'admin'].includes(d.role) && (
                  <label>
                    Housekeeping
                    <select
                      value={unit(stay.unit)?.clean}
                      onChange={(e) =>
                        save({ action: 'clean', id: stay.unit, value: e.target.value }, false)
                      }
                    >
                      {['clean', 'dirty', 'inspecting'].map((n) => (
                        <option key={n}>{n}</option>
                      ))}
                    </select>
                  </label>
                )}
                {desk && stay.status !== 'blocked' && (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault()
                      const room = new FormData(e.currentTarget).get('room')
                      void save({ action: 'move', id: stay.id, unit: room })
                    }}
                  >
                    <label>
                      Room
                      <select name="room" required defaultValue={stay.unit ?? ''}>
                        <option value="">Choose a room</option>
                        {d.units.map((u) => (
                          <option value={u.id} key={u.id}>
                            {u.property} · {u.number} {u.room}
                          </option>
                        ))}
                      </select>
                    </label>
                    <button className="outline" disabled={busy}>
                      {stay.unit ? 'Move guest' : 'Assign room'}
                    </button>
                  </form>
                )}
                {desk && stay.status === 'hold' && (
                  <button className="primary" onClick={() => save({ action: 'confirm', id: stay.id })}>
                    Confirm hold
                  </button>
                )}
                {desk && stay.status === 'confirmed' && stay.start <= now && (
                  <button
                    className="outline"
                    onClick={() => {
                      if (window.confirm('Mark as a no-show and release the remaining nights?'))
                        void save({ action: 'no_show', id: stay.id })
                    }}
                  >
                    Mark no-show
                  </button>
                )}
                {stay.channel === 'Direct' ? (
                  <>
                    {stay.status !== 'blocked' && (
                      <button
                        className="outline"
                        onClick={() => save({ action: 'extend', id: stay.id, end: plus(stay.end, 1) })}
                      >
                        Extend one night
                      </button>
                    )}
                    <button
                      className="danger"
                      onClick={() => {
                        if (
                          stay.status === 'blocked' ||
                          window.confirm('Cancel this reservation and release the dates?')
                        )
                          void save({ action: 'cancel', id: stay.id })
                      }}
                    >
                      {stay.status === 'blocked' ? 'Unblock dates' : 'Cancel reservation'}
                    </button>
                  </>
                ) : (
                  <p>Manage date changes and cancellation through {stay.channel}.</p>
                )}
              </>
            )}
            {mode === 'logs' && (
              <>
                <p>
                  {sync.pending} pending · {sync.failed} failed
                </p>
                {sync.failed > 0 && (
                  <p>Review your channel credentials and room mappings before resyncing.</p>
                )}
                <button className="primary" onClick={() => save({ action: 'sync' })}>
                  <RefreshCw />
                  Sync now
                </button>
                {d.logs.map((l, i) => (
                  <div key={i} className="list">
                    <span>
                      {new Date(l.stamp).toLocaleTimeString()}
                      {l.path && <small>{l.path}</small>}
                      {l.task && <small>Task {l.task}</small>}
                    </span>
                    <span>
                      {l.code} · {l.ms} ms
                    </span>
                  </div>
                ))}
              </>
            )}
            {mode === 'connect' && (
              <Connect
                data={d}
                rooms={rooms}
                done={() => {
                  close()
                  void load()
                  notice('Initial sync queued')
                }}
              />
            )}
            {mode === 'channel' && channelData && (
              <form onSubmit={submit}>
                <Badge name={channelData.name} />
                <label>
                  Commission markup (%)
                  <input
                    type="number"
                    step=".01"
                    name="percent"
                    required
                    defaultValue={channelData.markup}
                  />
                </label>
                <button className="primary">Save and sync</button>
                <button type="button" className="outline" onClick={() => open('connect')}>
                  {channelData.provider === 'channex'
                    ? 'Open channel connections'
                    : 'Reconnect listings'}
                </button>
              </form>
            )}
            {mode === 'room' && rooms && (
              <RoomForm
                properties={rooms.properties}
                target={editing}
                currency={d.org.default_currency}
                save={save}
                busy={busy}
              />
            )}
            {mode === 'plan' && rooms && (
              <PlanForm
                properties={rooms.properties}
                target={editing}
                currency={d.org.default_currency}
                save={save}
                busy={busy}
              />
            )}
            {mode === 'rates' && rooms && (
              <BulkForm data={d} properties={rooms.properties} save={save} busy={busy} />
            )}
            {mode === 'property' && (
              <form onSubmit={submit}>
                {['property', 'city', 'address', 'country', 'room', 'unit', 'price'].map((key, i) => (
                  <label key={key}>
                    {
                      [
                        'Property name',
                        'City',
                        'Address',
                        'Country code',
                        'Room type',
                        'Unit number',
                        'Base rate',
                      ][i]
                    }
                    <input
                      name={key}
                      required
                      type={key === 'price' ? 'number' : 'text'}
                      maxLength={key === 'country' ? 2 : 120}
                    />
                  </label>
                ))}
                <button className="primary">Create property</button>
              </form>
            )}
            {mode === 'settings' && (
              <>
                <h3>{d.org.name}</h3>
                <p>
                  {d.user} · {d.role.replaceAll('_', ' ')}
                  {!d.local && ' · Two-step sign-in on'}
                </p>
                <div className="list">
                  Billing · {d.org.billing_status}
                  <b>{d.units.length} active units</b>
                </div>
                <form onSubmit={submit}>
                  <label>
                    Tax (%)
                    <input
                      name="tax"
                      type="number"
                      step=".01"
                      required
                      defaultValue={d.org.tax_percentage ?? undefined}
                    />
                  </label>
                  <label>
                    Tourism fee per night
                    <input
                      name="fee"
                      type="number"
                      step=".01"
                      required
                      defaultValue={d.org.tourism_fee ?? undefined}
                    />
                  </label>
                  <button className="primary">Save tax rules</button>
                </form>
                {['owner', 'admin'].includes(d.role) && <TeamPanel user={d.user} role={d.role} />}
                <button className="outline" onClick={subscribe}>
                  <Bell />
                  Enable push alerts
                </button>
                {!d.local && (
                  <button onClick={signOut}>
                    <LogOut />
                    Sign out
                  </button>
                )}
              </>
            )}
            {error && <p role="alert">{error}</p>}
          </aside>
        </div>
      )}
      {(toast || (!mode && error)) && (
        <div
          className="toast"
          onClick={() => {
            notice('')
            fail('')
          }}
        >
          <Check />
          {error || toast}
        </div>
      )}
    </>
  )
}
