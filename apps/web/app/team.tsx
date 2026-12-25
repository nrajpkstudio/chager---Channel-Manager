import { useEffect, useState, type FormEvent } from 'react'
import { Copy, X } from 'lucide-react'
import { api, fmt } from './model'
type Team = {
  roles: string[]
  members: { user: string; role: string }[]
  invites: { id: string; user: string; role: string; expires: string }[]
  properties: { id: string; name: string }[]
  mail: boolean
}
const label = (role: string) => role[0].toUpperCase() + role.slice(1).replaceAll('_', ' ')
export function TeamPanel({ user, role }: { user: string; role: string }) {
  const [team, set] = useState<Team>(),
    [picked, pick] = useState('front_desk'),
    [link, share] = useState(''),
    [note, say] = useState(''),
    [error, fail] = useState(''),
    [busy, wait] = useState(false)
  const load = () => api<Team>('team').then(set)
  useEffect(() => {
    load().catch((e: Error) => fail(e.message))
  }, [])
  async function run(action: () => Promise<string>) {
    if (busy) return
    wait(true)
    fail('')
    say('')
    share('')
    try {
      say(await action())
      await load()
    } catch (e) {
      fail((e as Error).message)
    } finally {
      wait(false)
    }
  }
  function invite(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const form = e.currentTarget
    const fields = new FormData(form)
    void run(async () => {
      const sent = await api<{ emailed: boolean; link: string }>('team/invite', {
        user: fields.get('user'),
        role: picked,
        properties: fields.getAll('properties'),
      })
      form.reset()
      if (sent.emailed) return 'Invitation sent. The link works for 3 days.'
      share(sent.link)
      return 'No email was sent. Pass this private link on yourself. It works for 3 days.'
    })
  }
  return (
    <section className="team">
      <h3>Team</h3>
      {team?.members.map((m) => (
        <div className="list" key={m.user}>
          <span>
            {m.user}
            <small>{label(m.role)}</small>
          </span>
          {m.user !== user && (role === 'owner' || m.role !== 'owner') && (
            <button
              disabled={busy}
              onClick={() => {
                if (confirm(`Remove ${m.user}? They are signed out at once.`))
                  void run(async () => {
                    await api('team/remove', { user: m.user })
                    return 'Removed'
                  })
              }}
            >
              Remove
            </button>
          )}
        </div>
      ))}
      {team?.invites.map((i) => (
        <div className="list" key={i.id}>
          <span>
            {i.user}
            <small>
              {label(i.role)} · Invited, expires {fmt(i.expires)}
            </small>
          </span>
          <button
            aria-label={'Cancel invitation for ' + i.user}
            disabled={busy}
            onClick={() =>
              run(async () => {
                await api('team/cancel', { id: i.id })
                return 'Invitation cancelled'
              })
            }
          >
            <X />
          </button>
        </div>
      ))}
      <form onSubmit={invite}>
        <label>
          Email address
          <input name="user" type="email" maxLength={200} required />
        </label>
        <label>
          Role
          <select value={picked} onChange={(e) => pick(e.target.value)}>
            {team?.roles.map((r) => (
              <option key={r} value={r}>
                {label(r)}
              </option>
            ))}
          </select>
        </label>
        {picked === 'property_owner' &&
          team?.properties.map((p) => (
            <label key={p.id} className="check">
              <input type="checkbox" name="properties" value={p.id} />
              {p.name}
            </label>
          ))}
        <button className="primary" disabled={busy}>
          {team?.mail === false ? 'Create invitation link' : 'Send invitation'}
        </button>
      </form>
      {note && <p role="status">{note}</p>}
      {link && (
        <button
          className="outline"
          onClick={() =>
            navigator.clipboard.writeText(link).then(
              () => say('Link copied'),
              () => prompt('Copy this link', link),
            )
          }
        >
          <Copy />
          Copy link
        </button>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  )
}
