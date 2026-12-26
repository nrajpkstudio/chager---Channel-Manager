'use client'
import Link from 'next/link'
import { useEffect, useState, type FormEvent } from 'react'
import { api } from '../model'
/** Asks for a link, or takes a new password when opened from one. The token stays after #. */
export default function Reset() {
  const [link, follow] = useState(false),
    [sent, deliver] = useState(''),
    [done, finish] = useState(false),
    [error, fail] = useState(''),
    [busy, wait] = useState(false)
  useEffect(() => {
    const read = () => follow(location.hash.length > 1)
    read()
    // The emailed link can open in this same tab, where only the part after # changes.
    window.addEventListener('hashchange', read)
    return () => window.removeEventListener('hashchange', read)
  }, [])
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (busy) return
    const { email, password, repeat, code } = Object.fromEntries(new FormData(e.currentTarget))
    if (password !== repeat) return fail('The passwords do not match')
    wait(true)
    fail('')
    try {
      if (link) {
        await api('reset/accept', { token: location.hash.slice(1), password, code })
        history.replaceState(null, '', location.pathname)
        finish(true)
      } else {
        await api('reset', { email })
        deliver(String(email))
      }
    } catch (e) {
      const { message } = e as Error
      fail(message === 'Sign in required' ? 'Check the authenticator code' : message)
    } finally {
      wait(false)
    }
  }
  return (
    <main>
      <form className="panel login" onSubmit={submit}>
        <h1>
          {done
            ? 'Password changed'
            : link
              ? 'Choose a new password'
              : sent
                ? 'Check your email'
                : 'Reset your password'}
        </h1>
        {done ? (
          <>
            <p>Every device was signed out. Sign in again with your new password.</p>
            {/* A full page load, so nothing from this page is carried into the workspace. */}
            <button type="button" className="primary" onClick={() => location.assign('/')}>
              Go to sign in
            </button>
          </>
        ) : link ? (
          <>
            <input
              key="password"
              name="password"
              type="password"
              placeholder="New password (12 characters or more)"
              autoComplete="new-password"
              minLength={12}
              maxLength={512}
              required
            />
            <input
              name="repeat"
              type="password"
              placeholder="Repeat password"
              autoComplete="new-password"
              required
            />
            <input
              name="code"
              placeholder="6-digit authenticator code"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]{6}"
              maxLength={6}
              required
            />
            <button className="primary" disabled={busy}>
              Change password
            </button>
            <p>
              Lost your authenticator app? Ask an owner or admin of your workspace to remove you and
              invite you again.
            </p>
          </>
        ) : sent ? (
          <p>
            If <b>{sent}</b> has an account, a link is on its way. It works for 1 hour. If you do not see
            it, check your spam folder.
          </p>
        ) : (
          <>
            <p>Enter your email and we will send you a link. Have your authenticator app ready.</p>
            <input
              key="email"
              name="email"
              type="email"
              placeholder="Email"
              autoComplete="username"
              maxLength={254}
              required
            />
            <button className="primary" disabled={busy}>
              Send link
            </button>
          </>
        )}
        {error && <p role="alert">{error}</p>}
        {!done && (
          <p>
            <Link href="/">Back to sign in</Link>
          </p>
        )}
      </form>
    </main>
  )
}
