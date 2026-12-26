import Fastify from 'fastify'
import type { ServerResponse } from 'node:http'
import { api, changeSchema } from '@guestfrom/shared'
import { ZodError } from 'zod'
import { cache } from '../../packages/cache'
import { production } from '../../packages/config'
import { pool } from '../../packages/db'
import { log, reason } from '../../packages/log'
import { audit } from '../../packages/audit'
import { authorized, deny, local, login } from './auth'
import { channels } from './channex'
import { connect } from './connect'
import { history, noteRead } from './history'
import { hooks } from './hooks'
import { mutate, snapshot } from './operations'
import { requestPayment } from './payments'
import { reset } from './reset'
import { signup } from './signup'
import { pulse } from './snapshot'
import { team } from './team'
const headers = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
  'Strict-Transport-Security': 'max-age=63072000; includeSubDomains',
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
}
const listed = () =>
  [
    process.env.APP_ORIGIN,
    ...(process.env.CORS_ORIGINS?.split(',') ?? []),
    ...(production() ? [] : ['http://localhost:3000', 'http://127.0.0.1:3000']),
  ]
    .map((o) => o?.trim())
    .filter(Boolean)
const streams = 10
export function buildApi() {
  const app = Fastify({
    bodyLimit: 1024 * 1024,
    requestTimeout: 20000,
    // Only a proxy on this machine may say who the client is, unless told otherwise.
    trustProxy: process.env.TRUST_PROXY?.split(',') ?? 'loopback',
  })
  let draining = false
  const open = new Map<ServerResponse, string>()
  app.setErrorHandler((err, req, reply) => {
    const e = err as { statusCode?: number; message?: string; code?: string }
    if (err instanceof ZodError || err instanceof RangeError || err instanceof SyntaxError)
      return reply.code(400).send({ error: 'Check the submitted values' })
    if (e.code === '23P01') return reply.code(409).send({ error: 'Dates are occupied' })
    if (e.code === '55P03' || e.code === '57014' || e.code === '40P01')
      return reply.code(503).header('Retry-After', '1').send({ error: 'Busy. Try again in a moment' })
    if (e.statusCode && (e.statusCode < 500 || e.statusCode === 503))
      return reply.code(e.statusCode).send({ error: e.message })
    log('error', 'request_failed', { method: req.method, route: req.routeOptions.url, ...reason(err) })
    return reply.code(500).send({ error: 'Unable to complete this operation' })
  })
  app.addHook('onRequest', async (req, reply) => {
    reply.headers(headers)
    const { origin } = req.headers
    const hook = req.url.startsWith('/hooks/')
    if (origin && !hook) {
      reply.header('Vary', 'Origin')
      if (listed().includes(origin))
        reply.headers({
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Credentials': 'true',
          'Access-Control-Allow-Headers': 'content-type, x-guestfrom, authorization',
          'Access-Control-Allow-Methods': 'GET, POST',
          'Access-Control-Max-Age': '600',
        })
      else if (req.method !== 'GET') return reply.code(403).send({ error: 'Origin not allowed' })
    }
    if (req.method === 'OPTIONS') return reply.code(204).send()
    // A browser cannot add this header across sites without the preflight above.
    if (
      req.method === 'POST' &&
      !hook &&
      !req.url.startsWith('/oauth/approve') &&
      req.headers['x-guestfrom'] !== '1'
    )
      return reply.code(403).send({ error: 'Missing request header' })
  })
  app.addHook('preClose', async () => {
    draining = true
    for (const response of open.keys()) response.end()
  })
  app.options('/*', async (_req, reply) => reply.code(204).send())
  app.register(hooks)
  app.register(login)
  app.register(connect)
  app.register(channels)
  app.register(history)
  app.register(team)
  app.register(signup)
  app.register(reset)
  app.get('/healthz', async () => ({ ok: true }))
  app.get('/readyz', async (_req, reply) => {
    const [database, redis] = await Promise.all(
      [pool.query('select 1'), cache().ping()].map((check: Promise<unknown>) =>
        check.then(
          () => true,
          () => false,
        ),
      ),
    )
    const ok = database && redis && !draining
    return reply.code(ok ? 200 : 503).send({ ok, database, redis })
  })
  app.get(api.workspace.path, async (req) => {
    const data = await authorized(req, async (tx, user, role, from) => {
      if (role !== 'housekeeping' && (await noteRead(tx.org, user)))
        await audit(tx, { ...from, actor: user, action: 'workspace_read', detail: { role } })
      return snapshot(tx, user, role)
    })
    return { ...data, local: local() }
  })
  app.post(api.change.path, async (req) => {
    const change = changeSchema.parse(req.body)
    if (change.action === 'payment') return requestPayment(req, change.id)
    return authorized(req, (tx, user, role, from) => mutate(tx, user, role, change, from))
  })
  app.get('/events', async (req, reply) => {
    if (draining) throw deny('Restarting', 503)
    // Access is checked again on every beat, so a removed or demoted person is cut off within seconds.
    const status = () =>
      authorized(req, async (tx, user, role) => ({
        who: tx.org + user,
        data: await pulse(tx, user, role),
      }))
    const first = await status()
    if ([...open.values()].filter((who) => who === first.who).length >= streams)
      throw deny('Too many open dashboards', 429)
    reply.hijack()
    const { raw } = reply
    raw.writeHead(200, {
      ...headers,
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    open.set(raw, first.who)
    const send = (data: unknown) => raw.write('data: ' + JSON.stringify(data) + '\n\n')
    send(first.data)
    let busy = false
    const timer = setInterval(
      () => {
        if (busy) return
        busy = true
        status()
          .then((s) => send(s.data))
          .catch(() => raw.end())
          .finally(() => (busy = false))
      },
      Number(process.env.SSE_INTERVAL_MS ?? 3000),
    )
    raw.on('close', () => {
      clearInterval(timer)
      open.delete(raw)
    })
  })
  return app
}
