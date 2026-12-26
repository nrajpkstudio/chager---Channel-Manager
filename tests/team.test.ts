import { afterEach, expect, it, vi } from 'vitest'
import { URI } from 'otpauth'
import { randomBytes, randomUUID } from 'node:crypto'
import { client } from './client'
import { fixture } from './fixture'
import { tenant } from '../packages/db'
import { assign } from '../packages/ari-engine'
import { mutate } from '../apps/api/operations'
import { cell } from '../apps/api/history'
import { notify } from '../apps/worker/notify'
import { signals } from '../apps/worker/lifecycle'

afterEach(() => vi.unstubAllEnvs())
const code = (uri: string) => {
  const parsed = URI.parse(uri)
  if (!('generate' in parsed)) throw Error('Not an authenticator')
  return parsed.generate()
}
const anonymous = { 'x-guestfrom': '1' }
it('L04 invites, activates, changes and removes a member, ending their access everywhere', async () => {
  const f = await fixture(),
    c = await client(f.org, { boss: 'owner', admin: 'admin', desk: 'front_desk' })
  const name = 'new-' + randomUUID().slice(0, 8)
  const password = randomBytes(12).toString('hex')
  const accept = (payload: object) =>
    c.app.inject({ method: 'POST', url: '/team/accept', payload, headers: anonymous })
  try {
    expect((await c.post('desk', '/team/invite', { user: name, role: 'admin' })).statusCode).toBe(403)
    expect((await c.post('admin', '/team/invite', { user: name, role: 'owner' })).statusCode).toBe(403)
    const { token } = (
      await c.post('admin', '/team/invite', {
        user: name,
        role: 'property_owner',
        properties: [f.property],
      })
    ).json()
    expect(JSON.stringify((await c.get('admin', '/team')).json())).not.toContain(token.split('.')[1])
    expect((await accept({ token: token + 'x' })).statusCode).toBe(404)
    expect((await accept({ token: randomUUID() + '.' + token.split('.')[1] })).statusCode).toBe(404)
    const { otpauth } = (await accept({ token })).json()
    expect((await accept({ token, password, code: '000000' })).statusCode).toBe(401)
    expect((await accept({ token, password, code: code(otpauth) })).statusCode).toBe(200)
    expect((await accept({ token, password, code: code(otpauth) })).statusCode).toBe(404)
    const signIn = () =>
      c.app.inject({
        method: 'POST',
        url: '/mobile/login',
        payload: { user: name, password, code: code(otpauth) },
        headers: { ...anonymous, 'x-forwarded-for': `198.51.100.${1 + (randomBytes(1)[0] % 250)}` },
      })
    const session = (await signIn()).json()
    const workspace = () =>
      c.app.inject({ url: '/workspace', headers: { authorization: 'Bearer ' + session.token } })
    expect((await workspace()).json()).toMatchObject({
      role: 'property_owner',
      units: [{ property: 'Harbor' }],
    })
    // A role change ends old sessions, so nothing keeps the previous access.
    expect((await c.post('admin', '/team/role', { user: name, role: 'front_desk' })).statusCode).toBe(
      200,
    )
    expect((await workspace()).statusCode).toBe(401)
    expect((await c.post('admin', '/team/remove', { user: name })).statusCode).toBe(200)
    expect((await signIn()).statusCode).toBe(401)
    expect(await tenant(f.org, (tx) => tx.rows('select user_id from member_credentials'))).toEqual([])
    expect((await c.post('admin', '/team/remove', { user: 'boss' })).statusCode).toBe(403)
    expect((await c.post('boss', '/team/remove', { user: 'boss' })).statusCode).toBe(409)
    expect((await c.post('boss', '/team/role', { user: 'boss', role: 'admin' })).statusCode).toBe(409)
    expect(
      (
        await tenant(f.org, (tx) =>
          tx.rows<{ action: string }>(
            "select action from audit_events where action like 'member_%' order by created_at",
          ),
        )
      ).map((r) => r.action),
    ).toEqual(['member_invited', 'member_joined', 'member_role', 'member_removed'])
  } finally {
    await c.close()
    await f.cleanup()
  }
})
it('L05 manages doors: add several, assign, and never retire one with a stay ahead', async () => {
  const f = await fixture()
  const act = (command: object, role = 'admin') =>
    tenant(f.org, (tx) => mutate(tx, 'boss', role, command))
  try {
    await act({ action: 'unit_add', type: f.type, units: ['A1', 'A2', 'A3'] })
    await expect(act({ action: 'unit_add', type: f.type, units: ['A3', 'A4'] })).rejects.toMatchObject({
      statusCode: 409,
    })
    const units = await tenant(f.org, (tx) =>
      tx.rows<{ id: string; unit_number: string }>(
        'select id,unit_number from units order by unit_number',
      ),
    )
    expect(units.map((u) => u.unit_number)).toEqual(['1', 'A1', 'A2', 'A3'])
    const [, a1, a2] = units
    await act({ action: 'book', unit: a1.id, guest: 'Ada', start: '2031-01-01', end: '2031-01-02' })
    await expect(act({ action: 'unit_update', id: a1.id, status: 'archived' })).rejects.toMatchObject({
      statusCode: 409,
    })
    await act({ action: 'unit_update', id: a2.id, status: 'maintenance', housekeeper: 'maid' })
    await expect(
      act({ action: 'book', unit: a2.id, guest: 'Bo', start: '2031-01-01', end: '2031-01-02' }),
    ).rejects.toMatchObject({ statusCode: 409 })
    await expect(
      act({ action: 'unit_add', type: f.type, units: ['B1'] }, 'front_desk'),
    ).rejects.toMatchObject({ statusCode: 403 })
    expect(
      await tenant(f.org, (tx) =>
        tx.rows('select reason from ari_outbox where reason in ($1,$2) order by reason collate "C"', [
          'units_added',
          'unit_status',
        ]),
      ),
    ).toEqual([{ reason: 'unit_status' }, { reason: 'units_added' }])
  } finally {
    await f.cleanup()
  }
})
it('L06 pages through conversations and history without gaps or repeats', async () => {
  const f = await fixture(3),
    c = await client(f.org, { desk: 'front_desk', maid: 'housekeeping', yield: 'revenue_manager' })
  try {
    const ids = await tenant(f.org, async (tx) => {
      const made: string[] = []
      for (const [i, unit] of f.rooms.entries()) {
        const b = await assign(tx, {
          type: f.type,
          unit,
          start: '2031-01-01',
          end: '2031-01-02',
          guest: 'G' + i,
          amount: 1,
          channel: 'Airbnb',
          status: 'confirmed',
        })
        made.push(b!.id)
        // Every message shares one instant, which a time-only cursor would skip or repeat.
        await tx.rows(
          `insert into messages(reservation_id,thread_id,message_id,body,sender,status,scheduled_at) select $1,'t',$2||n,'m'||n,'guest','unread','2030-01-01' from generate_series(1,5) n`,
          [b!.id, 'x' + i + '-'],
        )
      }
      return made
    })
    const walk = async (url: string, field: string, key: string) => {
      const seen: string[] = []
      let next: string | null = null
      do {
        const page: Record<string, Record<string, string>[]> & { next: string | null } = (
          await c.get('desk', url + '?limit=2' + (next ? '&before=' + encodeURIComponent(next) : ''))
        ).json()
        expect(page[field].length).toBeLessThanOrEqual(2)
        seen.push(...page[field].map((r) => r[key]))
        next = page.next
      } while (next)
      return seen.sort()
    }
    expect(await walk('/inbox', 'conversations', 'booking')).toEqual([...ids].sort())
    expect(await walk('/inbox/' + ids[0], 'messages', 'body')).toEqual(['m1', 'm2', 'm3', 'm4', 'm5'])
    expect((await c.get('maid', '/inbox')).statusCode).toBe(403)
    expect((await c.get('yield', '/inbox/' + ids[0])).statusCode).toBe(403)
    expect((await c.get('desk', "/inbox?before='; select 1")).statusCode).toBe(400)
  } finally {
    await c.close()
    await f.cleanup()
  }
})
it('F04 announces a booking once, only to people who handle arrivals, and forgets dead browsers', async () => {
  const f = await fixture()
  const member = (user: string, role: string) =>
    tenant(f.org, async (tx) => {
      await tx.rows('insert into organization_members(user_id,role) values($1,$2)', [user, role])
      await tx.rows('insert into subscriptions(endpoint,subscription,user_id) values($1,$2,$1)', [
        user,
        { endpoint: user, keys: { p256dh: '', auth: '' } },
      ])
    })
  try {
    for (const [user, role] of [
      ['desk', 'front_desk'],
      ['gone', 'admin'],
      ['maid', 'housekeeping'],
      ['landlord', 'property_owner'],
    ])
      await member(user, role)
    await tenant(f.org, (tx) =>
      mutate(tx, 'x', 'owner', {
        action: 'book',
        unit: f.rooms[0],
        guest: 'A',
        start: '2031-01-01',
        end: '2031-01-02',
      }),
    )
    const sent: string[] = []
    const send = async (s: { endpoint: string }) => {
      sent.push(s.endpoint)
      if (s.endpoint === 'gone') throw Object.assign(Error('expired'), { statusCode: 410 })
    }
    await Promise.all([notify(f.org, send), notify(f.org, send)])
    await notify(f.org, send)
    expect(sent.sort()).toEqual(['desk', 'gone'])
    expect(
      (
        await tenant(f.org, (tx) =>
          tx.rows<{ user_id: string }>('select user_id from subscriptions order by user_id'),
        )
      ).map((s) => s.user_id),
    ).toEqual(['desk', 'landlord', 'maid'])
  } finally {
    await f.cleanup()
  }
})
it('P18 exposes the queue ages and failures an operator should be alerted on', async () => {
  const f = await fixture()
  try {
    expect(await signals(f.org)).toMatchObject({
      queued: 0,
      queue_age: 0,
      failed_webhooks: 0,
      unmapped: 0,
      sync_lag: null,
    })
    await tenant(f.org, async (tx) => {
      await tx.rows(
        "insert into ari_outbox(unit_type_id,start_date,end_date,reason,created_at) values($1,'2031-01-01','2031-01-01','x',now()-interval '90 seconds')",
        [f.type],
      )
      await tx.rows(
        "insert into webhook_inbox(provider_code,event_type,external_event_id,headers,payload,status) values('mock','booking','a','{}','{}','failed')",
      )
    })
    const now = await signals(f.org)
    expect(now).toMatchObject({ queued: 1, failed_webhooks: 1 })
    expect(now.queue_age).toBeGreaterThanOrEqual(90)
  } finally {
    await f.cleanup()
  }
})
it('P09 exported cells cannot run as spreadsheet formulas', () => {
  expect(cell('=1+1')).toBe("'=1+1")
  expect(cell('a,"b"')).toBe('"a,""b"""')
  expect([cell(null), cell({ a: 1 })]).toEqual(['', '"{""a"":1}"'])
})
