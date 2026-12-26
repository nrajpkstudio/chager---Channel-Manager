import { useState, useRef, useEffect } from 'react'
import { Send, Paperclip, ChevronLeft, Clock, Info } from 'lucide-react'
import { Badge, fmt, amount, type Data, type Save, type Stay } from './model'
export function Inbox({ data, save, show }: { data: Data; save: Save; show: (b: Stay) => void }) {
  const [selected, set] = useState(''),
    [filter, filterBy] = useState('All'),
    [body, write] = useState(''),
    [attach, link] = useState(false),
    [schedule, sched] = useState(false)
  const bottom = useRef<HTMLDivElement>(null)
  const conversations = Array.from(new Set(data.messages.map((m) => m.booking).reverse())).flatMap(
    (id) => {
      const b = data.bookings.find((b) => b.id === id)
      if (!b) return []
      const messages = data.messages.filter((m) => m.booking === b.id)
      const last = messages[messages.length - 1],
        unread = messages.some((m) => m.status === 'unread')
      return [{ b, messages, last, unread }]
    },
  )
  const list = conversations.filter(
    ({ b, last, unread }) =>
      filter === 'All' ||
      (filter === 'Unread' && unread) ||
      (filter === 'Arriving' && b.start === data.org.today) ||
      (filter === 'Needs reply' && last.sender === 'guest'),
  )
  const thread = conversations.find((c) => c.b.id === selected) ?? list[0]
  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'nearest' })
  }, [thread?.last?.sent])
  const stay = thread?.b,
    unit = data.units.find((u) => u.id === stay?.unit)
  return (
    <div className={'inbox panel ' + (selected ? 'chatopen' : '')}>
      <section>
        <select
          aria-label="Filter conversations"
          value={filter}
          onChange={(e) => {
            filterBy(e.target.value)
            set('')
          }}
        >
          {['All', 'Unread', 'Arriving', 'Needs reply'].map((q) => (
            <option key={q}>{q}</option>
          ))}
        </select>
        {list.map(({ b, last, unread }) => (
          <button
            key={b.id}
            className={'conversation ' + (b.id === stay?.id ? 'chosen' : '')}
            onClick={() => {
              set(b.id)
              write('')
              if (unread) void save({ action: 'read', id: b.id }, false)
            }}
          >
            <strong>
              {b.guest} {unread && <i className="dot" />}
            </strong>
            <small>{last.body}</small>
            <Badge name={b.channel} />
          </button>
        ))}
        {!list.length && <p>No conversations in this filter.</p>}
      </section>
      {stay && thread && (
        <>
          <div className="chat">
            <header>
              <button className="mobile" onClick={() => set('')}>
                <ChevronLeft />
              </button>
              <strong>{stay.guest}</strong>
              <button aria-label="Reservation details" onClick={() => show(stay)}>
                <Info />
              </button>
            </header>
            <div className="stream">
              {thread.messages.map((m, i) => (
                <div key={i} className={'bubble ' + m.sender}>
                  {m.body}
                  {m.attachment && (
                    <a href={m.attachment} target="_blank" rel="noreferrer">
                      Attachment
                    </a>
                  )}
                  <small>
                    {new Date(m.sent).toLocaleString()} · {m.status}
                  </small>
                </div>
              ))}
              <div ref={bottom} />
            </div>
            <form
              key={stay.id}
              onSubmit={async (e) => {
                e.preventDefault()
                const fields = new FormData(e.currentTarget),
                  time = String(fields.get('when') || '')
                if (
                  await save(
                    {
                      action: 'reply',
                      id: stay.id,
                      body,
                      attachment: fields.get('url') || undefined,
                      scheduled: time ? new Date(time).toISOString() : undefined,
                    },
                    false,
                  )
                ) {
                  write('')
                  link(false)
                  sched(false)
                }
              }}
            >
              <div className="flex">
                {['Check-in', 'Luggage', 'Thank you'].map((s, i) => (
                  <button
                    type="button"
                    className="outline"
                    key={s}
                    onClick={() =>
                      write(
                        [
                          'Check-in starts at 3 pm. We look forward to welcoming you!',
                          'Yes, we can store your luggage at reception.',
                          'Thank you for staying with us!',
                        ][i],
                      )
                    }
                  >
                    {s}
                  </button>
                ))}
              </div>
              {attach && <input name="url" type="url" required placeholder="HTTPS attachment URL" />}
              {schedule && <input type="datetime-local" name="when" required />}
              <textarea
                placeholder="Write a reply…"
                required
                value={body}
                onChange={(e) => write(e.target.value)}
              />
              <div className="flex">
                <button type="button" aria-label="Attach file link" onClick={() => link(!attach)}>
                  <Paperclip />
                </button>
                <button type="button" aria-label="Schedule message" onClick={() => sched(!schedule)}>
                  <Clock />
                </button>
                <button className="primary">
                  <Send />
                  {schedule ? 'Schedule' : 'Send'}
                </button>
              </div>
            </form>
          </div>
          <aside>
            <small>Reservation</small>
            <h3>{stay.guest}</h3>
            <Badge name={stay.channel} />
            <p>
              {fmt(stay.start)} – {fmt(stay.end)}
            </p>
            <p>
              {unit ? (
                <>
                  {unit.property}
                  <br />
                  {unit.room} · {unit.number}
                </>
              ) : (
                'No room assigned'
              )}
            </p>
            {unit && <p>Housekeeping · {unit.clean}</p>}
            <p>Total · {amount(stay.amount, stay.currency)}</p>
            {stay.paid > 0 && <p>Paid · {amount(stay.paid, stay.currency)}</p>}
            <button className="outline" onClick={() => show(stay)}>
              View reservation
            </button>
            {data.payments && stay.paid < stay.amount && (
              <button
                className="outline"
                onClick={() => save({ action: 'payment', id: stay.id }, false)}
              >
                Send payment link
              </button>
            )}
          </aside>
        </>
      )}
    </div>
  )
}
