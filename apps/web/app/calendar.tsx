import { useState, useRef, useMemo, useEffect } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import {
  Building2,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  CalendarDays,
  SlidersHorizontal,
} from 'lucide-react'
import {
  plus,
  fmt,
  diff,
  amount,
  Mark,
  color,
  type Stay,
  type Unit,
  type Data,
  type Mode,
  type Selection,
} from './model'
const label = 222,
  head = 72,
  wide = 91,
  rowsize = 58
type Row = { property: string; count: number } | Unit
const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
export function Calendar({
  data,
  show,
  select,
  jump,
}: {
  data: Data
  show: (b: Stay) => void
  select: (s: Selection, mode: Mode) => void
  jump: string
}) {
  const scroll = useRef<HTMLDivElement>(null)
  const now = data.org.today,
    origin = plus(now, -90)
  const [filter, setFilter] = useState(''),
    [offset, setOffset] = useState(89),
    [compact, setCompact] = useState(false)
  const [drag, setDrag] = useState<{ unit: string; from: number; to: number } | null>(null)
  const width = compact ? 67 : wide
  const properties = Array.from(new Set(data.units.map((u) => u.property)))
  const rows = useMemo(
    () =>
      properties
        .filter((p) => !filter || p === filter)
        .flatMap<Row>((p) => {
          const list = data.units.filter((u) => u.property === p)
          return [{ property: p, count: list.length }, ...list]
        }),
    [filter, data.units],
  )
  const index = useMemo(() => {
    const byRoom = new Map<string, Stay[]>()
    for (const b of data.bookings) {
      if (!b.unit) continue
      const list = byRoom.get(b.unit) ?? []
      list.push(b)
      byRoom.set(b.unit, list)
    }
    return { byRoom, rates: new Map(data.rates.map((r) => [r.plan + r.day, r])) }
  }, [data])
  const y = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroll.current,
    estimateSize: (i) => ('id' in rows[i] ? rowsize : 39),
    overscan: 5,
  })
  const x = useVirtualizer({
    count: 455,
    horizontal: true,
    getScrollElement: () => scroll.current,
    estimateSize: () => width,
    overscan: 3,
  })
  function go(n: number) {
    const next = Math.max(0, Math.min(454, n))
    setOffset(next)
    if (scroll.current) scroll.current.scrollLeft = next * width
  }
  useEffect(() => {
    x.measure()
    go(offset)
  }, [width])
  useEffect(() => {
    y.measure()
    if (scroll.current) scroll.current.scrollTop = 0
  }, [filter])
  useEffect(() => {
    if (jump) {
      setFilter('')
      requestAnimationFrame(() => {
        const i = data.units.findIndex((u) => u.id === jump)
        if (scroll.current && i >= 0)
          scroll.current.scrollTop = i * rowsize + 39 * properties.indexOf(data.units[i].property)
      })
    }
  }, [jump])
  useEffect(() => {
    function finish() {
      if (drag) {
        select(
          {
            unit: drag.unit,
            start: plus(origin, Math.min(drag.from, drag.to)),
            end: plus(origin, Math.max(drag.from, drag.to) + 1),
          },
          'rate',
        )
        setDrag(null)
      }
    }
    window.addEventListener('pointerup', finish)
    return () => window.removeEventListener('pointerup', finish)
  }, [drag, select])
  const first = plus(origin, offset),
    cols = x.getVirtualItems(),
    total = width * 455 + label
  const agenda = plus(first, 1)
  const current = data.units.filter((u) => !filter || u.property === filter)
  const occupied = current.filter((u) =>
    index.byRoom.get(u.id)?.some((b) => b.start <= now && b.end > now && b.status !== 'blocked'),
  ).length
  return (
    <>
      <div className="toolbar">
        <div className="flex">
          <div className="seg">
            <button aria-label="Previous week" onClick={() => go(offset - 7)}>
              <ChevronLeft />
            </button>
            <button onClick={() => go(89)}>Today</button>
            <button aria-label="Next week" onClick={() => go(offset + 7)}>
              <ChevronRight />
            </button>
          </div>
          <label className="month">
            <span>{fmt(agenda, { month: 'long', year: 'numeric' })}</span>
            <ChevronDown />
            <input
              type="date"
              aria-label="Jump to date"
              value={agenda}
              min={plus(origin, 1)}
              max={plus(origin, 435)}
              onClick={(e) => e.currentTarget.showPicker?.()}
              onChange={(e) => {
                if (e.target.value) go(diff(e.target.value, origin) - 1)
              }}
            />
          </label>
        </div>
        <div className="flex">
          <label className="picker">
            <Building2 />
            <select
              aria-label="Property filter"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            >
              <option value="">All properties</option>
              {properties.map((p) => (
                <option key={p}>{p}</option>
              ))}
            </select>
            <ChevronDown />
          </label>
          <button className="outline desktop" onClick={() => setCompact(!compact)}>
            <SlidersHorizontal />
            {compact ? 'Compact' : 'Comfortable'}
          </button>
        </div>
      </div>
      <div
        className="tape desktop"
        ref={scroll}
        onScroll={(e) => setOffset(Math.floor(e.currentTarget.scrollLeft / width))}
        onPointerCancel={() => setDrag(null)}
      >
        <div style={{ width: total }}>
          <div className="dayrow" style={{ height: head }}>
            <div className="corner fixed" style={{ width: label }}>
              <strong>Units</strong>
              <span className="counter">{current.length}</span>
            </div>
            {cols.map((c) => {
              const day = plus(origin, c.index),
                week = new Date(day).getUTCDay()
              return (
                <div
                  key={day}
                  className={
                    'date ' + (day === now ? 'active' : week === 0 || week === 6 ? 'weekend' : '')
                  }
                  style={{ left: label + c.start, width }}
                >
                  <span>{weekdays[week]}</span>
                  <b>{Number(day.slice(-2))}</b>
                </div>
              )
            })}
          </div>
          <div style={{ height: y.getTotalSize(), position: 'relative' }}>
            {y.getVirtualItems().map((v) => {
              const u = rows[v.index]
              const style = { height: v.size, top: v.start, width: total }
              if (!('id' in u))
                return (
                  <div key={u.property} className="group" style={style}>
                    <div className="fixed" style={{ width: label }}>
                      <Building2 />
                      {u.property}
                      <small>{u.count}</small>
                    </div>
                  </div>
                )
              return (
                <div key={u.id} className="unitrow" style={style}>
                  <div className="unit fixed" style={{ width: label }}>
                    <b>{u.number}</b>
                    <span>{u.room}</span>
                  </div>
                  {cols.map((c) => {
                    const day = plus(origin, c.index),
                      w = new Date(day).getUTCDay(),
                      r = index.rates.get(u.plan + day)
                    const selected =
                      drag &&
                      drag.unit === u.id &&
                      c.index >= Math.min(drag.from, drag.to) &&
                      c.index <= Math.max(drag.from, drag.to)
                    const edit = (mode: Mode) =>
                      select({ unit: u.id, start: day, end: plus(day, 1) }, mode)
                    return (
                      <button
                        key={day}
                        data-room={u.number}
                        data-col={c.index}
                        aria-label={u.number + ' ' + day}
                        className={
                          'cell ' +
                          (selected
                            ? 'selected'
                            : day === now
                              ? 'today'
                              : w === 0 || w === 6
                                ? 'weekend'
                                : '')
                        }
                        style={{ left: label + c.start, width }}
                        onPointerDown={(e) => {
                          if (e.button === 0) setDrag({ unit: u.id, from: c.index, to: c.index })
                        }}
                        onPointerEnter={() => {
                          if (drag?.unit === u.id) setDrag({ ...drag, to: c.index })
                        }}
                        onKeyDown={(e) => {
                          const key = e.key.toLowerCase()
                          if (['r', 'b', 'enter'].includes(key)) {
                            e.preventDefault()
                            edit(key === 'b' ? 'block' : 'rate')
                          }
                          if (key.startsWith('arrow')) {
                            e.preventDefault()
                            const n = c.index + (key === 'arrowleft' ? -1 : key === 'arrowright' ? 1 : 0)
                            const room =
                              current[
                                current.indexOf(u) +
                                  (key === 'arrowup' ? -1 : key === 'arrowdown' ? 1 : 0)
                              ]
                            if (room) {
                              const target = Array.from(
                                scroll.current?.querySelectorAll<HTMLButtonElement>(
                                  '[data-col="' + n + '"]',
                                ) ?? [],
                              ).find((el) => el.dataset.room === room.number)
                              target?.focus()
                            }
                          }
                        }}
                      >
                        {r?.stop ? 'Closed' : amount(r?.price ?? u.price, data.org.default_currency)}
                        {r && (r.cta || r.ctd || r.min > 1) && <i />}
                      </button>
                    )
                  })}
                  {(index.byRoom.get(u.id) ?? [])
                    .filter((b) => b.end > first && b.start < plus(first, 30))
                    .map((b) => {
                      const blocked = b.status === 'blocked',
                        name = blocked ? 'Blocked' : b.channel
                      const left = Math.max(diff(b.start, origin), offset)
                      return (
                        <button
                          key={b.id}
                          className={'stay ' + color(name)}
                          title={b.guest + ' · ' + fmt(b.start) + ' – ' + fmt(b.end)}
                          style={{
                            left: label + left * width + 4,
                            width: (diff(b.end, origin) - left) * width - 8,
                          }}
                          onClick={() => show(b)}
                        >
                          <Mark name={name} />
                          <span>{b.guest}</span>
                        </button>
                      )
                    })}
                </div>
              )
            })}
          </div>
        </div>
      </div>
      <div className="mobile">
        <div className="flex">
          <button aria-label="Previous day" onClick={() => go(offset - 1)}>
            <ChevronLeft />
          </button>
          <b>{fmt(agenda, { weekday: 'long', month: 'short', day: 'numeric' })}</b>
          <button aria-label="Next day" onClick={() => go(offset + 1)}>
            <ChevronRight />
          </button>
        </div>
        {current.map((u) => {
          const b = index.byRoom.get(u.id)?.find((b) => b.start <= agenda && b.end > agenda)
          return (
            <button
              className="list"
              key={u.id}
              onClick={() =>
                b ? show(b) : select({ unit: u.id, start: agenda, end: plus(agenda, 1) }, 'rate')
              }
            >
              <span>
                {u.number} · {u.room}
                <small>{u.property}</small>
              </span>
              <span className={b ? 'badge ' + color(b.channel) : ''}>{b ? b.guest : 'Available'}</span>
            </button>
          )
        })}
      </div>
      <div className="footer">
        <div className="flex legend">
          {['Airbnb', 'Booking.com', 'Direct', 'Blocked'].map((n) => (
            <span key={n}>
              <i className={color(n)} />
              {n}
            </span>
          ))}
        </div>
        <span className="flex">
          <CalendarDays />
          {occupied} of {current.length} occupied today
        </span>
      </div>
    </>
  )
}
