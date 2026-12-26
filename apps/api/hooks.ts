import { createHash } from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { production } from '../../packages/config'
import { serves, tenant } from '../../packages/db'
import { hookKey, verify } from '../../packages/security'
import { stripeEvent } from './stripe'
import { supportMail } from './support'
const tolerance = 300000
// Channex keeps retrying an event for a day. A repeat is harmless: it only names a booking, which is then fetched.
const retried = 25 * 3600000
/** Seconds, milliseconds or an ISO time. Providers that omit the zone mean UTC. */
export function moment(value: unknown) {
  if (typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value))) {
    const n = Number(value)
    return n < 1e11 ? n * 1000 : n
  }
  if (typeof value !== 'string') return NaN
  return Date.parse(/(Z|[+-]\d\d:?\d\d)$/.test(value) ? value : value.replace(' ', 'T') + 'Z')
}
export function verifyHook(
  org: string,
  provider: string,
  raw: string,
  headers: IncomingHttpHeaders,
  now = Date.now(),
) {
  const fresh = (value: unknown, age = tolerance) =>
    now - moment(value) <= age && moment(value) - now <= tolerance
  // The previous secret keeps working while a rotation is rolled out to the provider.
  const names = [
    'WEBHOOK_SECRET',
    ...(process.env.WEBHOOK_SECRET_PREVIOUS ? ['WEBHOOK_SECRET_PREVIOUS'] : []),
  ]
  const signature = headers['x-signature'],
    stamp = headers['x-timestamp'],
    token = headers['x-channex-token']
  if (typeof signature === 'string' && typeof stamp === 'string')
    return (
      fresh(stamp) &&
      names.some((n) =>
        verify(hookKey(org, provider, n), stamp + '.' + raw, signature.replace(/^sha256=/, '')),
      )
    )
  if (provider !== 'channex' || typeof token !== 'string') return false
  // Constant-time comparison of the shared header, then the provider's own send time.
  if (!names.some((n) => verify(hookKey(org, provider, n), 'token', token))) return false
  const body = z.object({ timestamp: z.unknown() }).safeParse(JSON.parse(raw))
  return body.success && fresh(body.data.timestamp, retried)
}
/** A booking change or a message has its own ID, so the same one is recognized however it arrives. */
const named = z.object({ revision_id: z.string().min(1).max(100) })
const written = z.object({ id: z.string().min(1).max(100), message_thread_id: z.string() })
function identity(event: z.infer<typeof envelope>) {
  if (event.id) return event.id
  const change = event.event.startsWith('booking') && named.safeParse(event.payload).data
  if (change) return 'revision:' + change.revision_id
  const message = event.event === 'message' && written.safeParse(event.payload).data
  if (message) return 'message:' + message.id
}
const envelope = z.object({
  id: z.string().min(1).max(200).optional(),
  event: z.string().max(100),
  property_id: z.string().optional(),
  payload: z.unknown(),
})
export async function hooks(app: FastifyInstance) {
  app.removeContentTypeParser('application/json')
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) =>
    done(null, body),
  )
  app.post('/hooks/stripe', async (req) =>
    stripeEvent(z.string().parse(req.body), String(req.headers['stripe-signature'] ?? '')),
  )
  app.post('/hooks/resend', async (req) => supportMail(z.string().parse(req.body), req.headers))
  app.post('/hooks/:org/:provider', async (req, reply) => {
    const { org, provider } = z
      .object({ org: z.uuid(), provider: z.enum(['mock', 'channex']) })
      .parse(req.params)
    if (provider === 'mock' && production()) return reply.code(404).send({ error: 'Not found' })
    const raw = z.string().parse(req.body)
    if (!(await serves(org)) || !verifyHook(org, provider, raw, req.headers))
      return reply.code(401).send({ error: 'Invalid signature' })
    const event = envelope.parse(JSON.parse(raw))
    // Without a provider ID, the exact bytes identify a repeat.
    const id = identity(event) ?? createHash('sha256').update(raw).digest('hex')
    const accepted = await tenant(org, (tx) =>
      tx.rows(
        `insert into webhook_inbox(provider_code,event_type,external_event_id,headers,payload)
 values($1,$2,$3,$4,$5) on conflict do nothing returning id`,
        [provider, event.event, id, { 'content-type': req.headers['content-type'] }, raw],
      ),
    )
    return { accepted: accepted.length === 1 }
  })
}
