import { useEffect, useState } from 'react'
import { CheckCircle2, ArrowUpRight } from 'lucide-react'
import { api, Badge, type Data } from './model'
interface Review {
  name: string
  rooms: { name: string; matched?: string; photo?: string; count: number }[]
}
export function Connect({ data, done }: { data: Data; done: () => void }) {
  const [review, show] = useState<Review>(),
    [state, set] = useState(''),
    [loading, wait] = useState(false),
    [error, fail] = useState('')
  useEffect(() => {
    function receive(e: MessageEvent) {
      if (e.origin !== location.origin || !e.data?.guestfrom) return
      const s = String(e.data.guestfrom)
      set(s)
      api<Review>('oauth/review/' + encodeURIComponent(s))
        .then(show)
        .catch((e) => fail(e.message))
        .finally(() => wait(false))
    }
    window.addEventListener('message', receive)
    return () => window.removeEventListener('message', receive)
  }, [])
  const units = Array.from(new Map(data.units.map((u) => [u.type, u])).values())
  return (
    <>
      <p>
        {data.local
          ? 'Adds sample listings. Your real channel accounts are not contacted.'
          : 'Authorize listing import and availability sync.'}
      </p>
      {!review ? (
        ['Airbnb', 'Booking.com'].map((n) => (
          <button
            key={n}
            className="list"
            onClick={() => {
              const popup = window.open(
                '/api/oauth/start/' + n,
                'guestfrom-connect',
                'width=530,height=630',
              )
              if (!popup) fail('Allow pop-ups to continue')
              else wait(true)
            }}
          >
            <Badge name={n} />
            Connect {n}
            <ArrowUpRight />
          </button>
        ))
      ) : (
        <form
          onSubmit={async (e) => {
            e.preventDefault()
            wait(true)
            try {
              await api('oauth/finish', {
                state,
                matches: new FormData(e.currentTarget).getAll('match'),
              })
              done()
            } catch (e) {
              fail((e as Error).message)
            } finally {
              wait(false)
            }
          }}
        >
          <strong className="flex">
            <CheckCircle2 /> {review.name} authorized
          </strong>
          <p>
            {review.rooms.length} listings · {review.rooms.filter((r) => r.photo).length} photos ·{' '}
            {review.rooms.reduce((a, b) => a + b.count, 0)} stays
          </p>
          {review.rooms.map((r, i) => (
            <label key={i}>
              {r.name}
              <select name="match" required defaultValue={r.matched ?? ''}>
                <option value="">Match a room type</option>
                {units.map((u) => (
                  <option key={u.type} value={u.type}>
                    {u.property} · {u.room}
                  </option>
                ))}
              </select>
            </label>
          ))}
          <button className="primary" disabled={loading || !review.rooms.length}>
            Go live
          </button>
        </form>
      )}
      {loading && <p>{state ? 'Importing and matching listings…' : 'Waiting for authorization…'}</p>}
      {error && <p role="alert">{error}</p>}
    </>
  )
}
