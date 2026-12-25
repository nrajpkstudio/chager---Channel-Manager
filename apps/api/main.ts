import Fastify from 'fastify'
import { ZodError } from 'zod'
import { authorized, local, login } from './auth'
import { connect } from './connect'
import { hooks } from './hooks'
import { mutate, snapshot } from './operations'
import { pool } from '../../packages/db'
const app = Fastify({ bodyLimit: 1024 * 1024 })
app.setErrorHandler((err, _, reply) => {
  const e = err as { statusCode?: number; message?: string; code?: string }
  if (err instanceof ZodError || err instanceof RangeError || err instanceof SyntaxError)
    return reply.code(400).send({ error: 'Check the submitted values' })
  if (e.code === '23P01') return reply.code(409).send({ error: 'Dates are occupied' })
  if (e.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ error: e.message })
  console.error(e.code ?? 'operation_failed')
  return reply.code(500).send({ error: 'Unable to complete this operation' })
})
app.addHook('onRequest', async (req, reply) => {
  reply.header('Cache-Control', 'no-store')
  if (
    req.method === 'POST' &&
    !req.url.startsWith('/hooks/') &&
    !req.url.startsWith('/oauth/approve') &&
    req.headers['x-chager'] !== '1'
  )
    return reply.code(403).send({ error: 'Missing request header' })
})
app.register(hooks)
app.register(login)
app.register(connect)
app.get('/workspace', async (req) => ({ ...(await authorized(req, snapshot)), local }))
app.post('/change', async (req, reply) => {
  const response = await authorized(req, (tx, user, role) => mutate(tx, user, role, req.body))
  if (response.error) reply.code(409)
  return response
})
app.get('/events', async (req, reply) => {
  const status = () =>
    authorized(req, (tx) =>
      tx.one(`select count(*) filter(where status in ('pending','processing','queued'))::int pending,
 (count(*) filter(where status='failed')+(select count(*) from webhook_inbox where status='failed'))::int failed,max(processed_at) stamp,
 (select max(updated_at) from reservations) booking,(select max(created_at) from messages) message from ari_outbox`),
    )
  const first = await status()
  reply.hijack()
  reply.raw.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  const send = (data: unknown) => reply.raw.write('data: ' + JSON.stringify(data) + '\n\n')
  send(first)
  const timer = setInterval(
    () =>
      status()
        .then(send)
        .catch(() => reply.raw.end()),
    3000,
  )
  reply.raw.on('close', () => clearInterval(timer))
})
await app.listen({ port: Number(process.env.API_PORT ?? 4000), host: '127.0.0.1' })
console.log('Chager API on', app.server.address())
async function close() {
  await app.close()
  await pool.end()
}
process.once('SIGTERM', close)
process.once('SIGINT', close)
