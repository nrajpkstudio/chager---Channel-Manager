import Fastify from 'fastify'
import { randomUUID } from 'node:crypto'
import { Channex } from '../packages/adapters'
type Body = Record<string, Record<string, unknown>>
export type Line = Record<string, unknown> & { date_from: string; date_to: string }
/** Answers like the documented Channex API and remembers what it was asked. */
export async function fakeChannex() {
  const app = Fastify({ bodyLimit: 20 * 1024 * 1024 })
  const made: { path: string; id: string; body: Record<string, unknown> }[] = [],
    changed: { path: string; body: Record<string, unknown> }[] = [],
    sent: { path: string; values: Line[]; task: string }[] = [],
    revisions = new Map<string, Record<string, unknown>>(),
    acked: string[] = [],
    replies: { thread: string; body: unknown }[] = [],
    asked: string[] = []
  const state = {
    warnings: [] as (object | string)[],
    /** Does the next create but loses the answer on the way back. */
    lose: '',
    /** Fails the next matching request once. */
    fail: undefined as { path: string; status: number; body?: object } | undefined,
  }
  app.addHook('onRequest', async (req, reply) => {
    asked.push(req.method + ' ' + req.url)
    if (req.headers['user-api-key'] !== 'platform')
      return reply.code(401).send({ errors: { code: 'unauthorized', title: 'Unauthorized' } })
    if (state.fail && req.url.startsWith(state.fail.path)) {
      const { status, body } = state.fail
      state.fail = undefined
      return reply.code(status).send(body ?? { errors: { code: 'error', title: 'Error' } })
    }
  })
  for (const [path, wrapper] of [
    ['/properties', 'property'],
    ['/room_types', 'room_type'],
    ['/rate_plans', 'rate_plan'],
    ['/webhooks', 'webhook'],
  ]) {
    app.post(path, async (req, reply) => {
      const body = (req.body as Body)[wrapper],
        id = randomUUID()
      // Titles are unique within a property for rooms and within a room for rates.
      const twin = made.some(
        (m) =>
          m.path === path &&
          path !== '/properties' &&
          m.body.title === body.title &&
          m.body.callback_url === body.callback_url &&
          m.body.property_id === body.property_id &&
          m.body.room_type_id === body.room_type_id,
      )
      if (twin)
        return reply
          .code(422)
          .send({ errors: { code: 'validation_error', details: { title: ['has already been taken'] } } })
      made.push({ path, id, body })
      if (state.lose === path) {
        state.lose = ''
        return reply.code(502).send()
      }
      return reply.code(201).send({ data: { id, type: wrapper, attributes: { id, ...body } } })
    })
    app.get(path, async (req) => {
      const query = req.query as Record<string, string>
      const data = made.filter(
        (m) => m.path === path && m.body.property_id === query['filter[property_id]'],
      )
      return {
        data: data.map(({ id, body }) => ({
          id,
          attributes: { id, ...body },
          relationships: body.room_type_id ? { room_type: { data: { id: body.room_type_id } } } : {},
        })),
        meta: { page: 1, total: data.length, limit: 100 },
      }
    })
    app.get(path + '/:id', async (req, reply) => {
      const found = made.find((m) => m.path === path && m.id === (req.params as { id: string }).id)
      return found
        ? { data: { id: found.id, attributes: found.body } }
        : reply.code(404).send({ errors: { code: 'resource_not_found', title: 'Resource Not Found' } })
    })
    app.put(path + '/:id', async (req, reply) => {
      const body = (req.body as Body)[wrapper]
      if (!made.some((m) => m.id === (req.params as { id: string }).id))
        return reply
          .code(404)
          .send({ errors: { code: 'resource_not_found', title: 'Resource Not Found' } })
      changed.push({ path: req.url, body })
      return { data: { type: wrapper, attributes: body } }
    })
  }
  for (const path of ['/availability', '/restrictions'])
    app.post(path, async (req) => {
      const task = randomUUID()
      sent.push({ path, values: (req.body as { values: Line[] }).values, task })
      const warnings = state.warnings
      state.warnings = []
      return { data: [{ id: task, type: 'task' }], meta: { message: 'Success', warnings } }
    })
  app.get('/availability', async () => ({ data: {} }))
  app.get('/booking_revisions/feed', async () => {
    const open = [...revisions].filter(([id]) => !acked.includes(id))
    return {
      data: open.map(([id, attributes]) => ({ id, type: 'booking_revision', attributes })),
      meta: { total: open.length, page: 1, limit: 100 },
    }
  })
  app.get('/booking_revisions/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    const attributes = revisions.get(id)
    if (!attributes) return reply.code(404).send({ errors: { code: 'resource_not_found' } })
    return { data: { id, type: 'booking_revision', attributes } }
  })
  app.post('/booking_revisions/:id/ack', async (req) => {
    acked.push((req.params as { id: string }).id)
    return { meta: { message: 'Success' } }
  })
  app.post('/message_threads/:id/messages', async (req) => {
    replies.push({ thread: (req.params as { id: string }).id, body: req.body })
    return { data: {} }
  })
  app.post('/auth/one_time_token', async () => ({ data: { token: 'one-time' }, meta: {} }))
  const url = await app.listen({ port: 0, host: '127.0.0.1' })
  let clock = 0
  return {
    url,
    channex: new Channex(url),
    made,
    changed,
    sent,
    acked,
    replies,
    asked,
    state,
    /** A booking as an OTA would create, change or cancel it. */
    book(
      property: string,
      rooms: { room: string | null; rate: string | null; start: string; end: string }[],
      { booking = randomUUID(), status = 'new' }: { booking?: string; status?: string } = {},
    ) {
      const id = randomUUID()
      revisions.set(id, {
        id,
        property_id: property,
        booking_id: booking,
        unique_id: 'BDC-1',
        ota_name: 'Booking.com',
        status,
        currency: 'USD',
        amount: '220.00',
        inserted_at: `2030-01-01T00:00:${String(clock++).padStart(2, '0')}.123456`,
        customer: { name: 'Ada', surname: 'Lovelace', mail: 'ada@example.com', phone: null },
        rooms: rooms.map((r) => ({
          room_type_id: r.room,
          rate_plan_id: r.rate,
          checkin_date: r.start,
          checkout_date: r.end,
          amount: '200.00',
          is_cancelled: false,
          occupancy: { adults: 2, children: 0, infants: 0 },
        })),
      })
      return { id, booking }
    },
    /** Channex clears away a property that has had no channel for a while. */
    remove(property: string) {
      for (let i = made.length - 1; i >= 0; i--)
        if (made[i].id === property || made[i].body.property_id === property) made.splice(i, 1)
    },
    close: () => app.close(),
  }
}
