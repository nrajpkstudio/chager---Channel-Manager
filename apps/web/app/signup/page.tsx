'use client'
import Link from 'next/link'
import { useEffect, useState, type FormEvent } from 'react'
import { api } from '../model'
import { PolicyLinks } from '../legal'
import { Setup } from '../setup'
type Offer = { open: boolean; currencies: { code: string; name: string }[] }
export default function SignUp() {
  const [link, follow] = useState<boolean>(),
    [offer, set] = useState<Offer>(),
    [sent, deliver] = useState(''),
    [error, fail] = useState(''),
    [busy, wait] = useState(false)
  useEffect(() => {
    const read = () => follow(location.hash.length > 1)
    read()
    // The emailed link can open in this same tab, where only the part after # changes.
    window.addEventListener('hashchange', read)
    api<Offer>('signup')
      .then(set)
      .catch((e: Error) => fail(e.message))
    return () => window.removeEventListener('hashchange', read)
  }, [])
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (busy) return
    const fields = Object.fromEntries(new FormData(e.currentTarget))
    wait(true)
    fail('')
    try {
      const { timeZone } = Intl.DateTimeFormat().resolvedOptions()
      await api('signup', { ...fields, timezone: timeZone })
      deliver(String(fields.email))
    } catch (e) {
      fail((e as Error).message)
    } finally {
      wait(false)
    }
  }
  if (link)
    return <Setup route="signup/accept" verb="Set up" intro="Your email is confirmed. One step left." />
  const closed = offer && !offer.open
  return (
    <main>
      <form className="panel login" onSubmit={submit}>
        <h1>{sent ? 'Check your email' : closed ? 'Sign-up is not open yet' : 'Create your account'}</h1>
        {sent ? (
          <>
            <p>
              We sent a link to <b>{sent}</b>. Open it within a day to finish. If you do not see it,
              check your spam folder.
            </p>
            <button type="button" className="outline" onClick={() => deliver('')}>
              Use a different email
            </button>
          </>
        ) : closed ? (
          <p>Ask the owner of your workspace to invite you.</p>
        ) : (
          offer && (
            <>
              <label>
                Business name
                <input name="business" autoComplete="organization" maxLength={80} required />
              </label>
              <label>
                Work email
                <input name="email" type="email" autoComplete="email" maxLength={254} required />
              </label>
              <label>
                Currency
                <select name="currency" required defaultValue="">
                  <option value="" disabled>
                    Choose a currency
                  </option>
                  {offer.currencies.map((c) => (
                    <option key={c.code} value={c.code}>
                      {c.code} · {c.name}
                    </option>
                  ))}
                </select>
                <small>Used for all your rates. It cannot be changed later.</small>
              </label>
              <button className="primary" disabled={busy}>
                {busy ? 'Sending…' : 'Continue'}
              </button>
            </>
          )
        )}
        {error && <p role="alert">{error}</p>}
        <p>
          Already have an account? <Link href="/">Sign in</Link>
        </p>
        <PolicyLinks />
      </form>
    </main>
  )
}
