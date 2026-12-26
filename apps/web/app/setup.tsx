'use client'
import { useState, type FormEvent } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import { api } from './model'
type Invite = { otpauth: string; user: string; workspace: string }
type Props = { route: 'team/accept' | 'signup/accept'; intro: string; verb: string }
/** Opened from an emailed link. The token stays after # and is only sent once the person chooses to continue. */
export function Setup({ route, intro, verb }: Props) {
  const [invite, set] = useState<Invite>(),
    [done, finish] = useState(false),
    [error, fail] = useState(''),
    [busy, wait] = useState(false)
  const token = () => location.hash.slice(1)
  async function run(action: () => Promise<void>) {
    if (busy) return
    wait(true)
    fail('')
    try {
      await action()
    } catch (e) {
      const { message } = e as Error
      fail(message === 'Sign in required' ? 'Check the authenticator code' : message)
    } finally {
      wait(false)
    }
  }
  const start = () => run(async () => set(await api<Invite>(route, { token: token() })))
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const { password, repeat, code } = Object.fromEntries(new FormData(e.currentTarget))
    if (password !== repeat) return fail('The passwords do not match')
    void run(async () => {
      await api(route, { token: token(), password, code })
      history.replaceState(null, '', location.pathname)
      finish(true)
    })
  }
  const secret = invite && new URL(invite.otpauth).searchParams.get('secret')
  return (
    <main>
      <form className="panel login" onSubmit={submit}>
        <h1>{done ? 'You’re all set' : invite ? verb + ' ' + invite.workspace : 'Guestfrom'}</h1>
        {done ? (
          <>
            <p>Sign in as {invite?.user} with your new password and authenticator code.</p>
            {/* A full page load, so nothing from this page is carried into the workspace. */}
            <button type="button" className="primary" onClick={() => location.assign('/')}>
              Go to sign in
            </button>
          </>
        ) : !invite ? (
          <>
            <p>{intro} You will need an authenticator app on your phone.</p>
            <button type="button" className="primary" disabled={busy} onClick={start}>
              Set up my account
            </button>
          </>
        ) : (
          <>
            <p>
              Your user name is <b>{invite.user}</b>. Scan this with your authenticator app.
            </p>
            <QRCodeSVG
              value={invite.otpauth}
              size={176}
              marginSize={2}
              title="Authenticator setup code"
            />
            <p>
              On this phone? <a href={invite.otpauth}>Open your authenticator app</a>, or enter this key:
              <code>{secret}</code>
            </p>
            <input
              name="username"
              autoComplete="username"
              value={invite.user}
              readOnly
              style={{ display: 'none' }}
            />
            <input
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
              Create account
            </button>
          </>
        )}
        {error && <p role="alert">{error}</p>}
      </form>
    </main>
  )
}
