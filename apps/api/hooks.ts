import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { tenant, orgs } from '../../packages/db'
import { validSignature } from '../../packages/adapters'
import { sign, secret } from '../../packages/security'
export const hookKey = (org: string, provider: string) =>
  sign(secret('WEBHOOK_SECRET'), org + ':' + provider)
export async function hooks(app: FastifyInstance) {
  app.removeContentTypeParser('application/json')
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) =>
    done(null, body),
  )
  app.post('/hooks/:org/:provider', async (req, reply) => {
    const { org, provider } = z
      .object({ org: z.uuid(), provider: z.enum(['mock', 'channex']) })
      .parse(req.params)
    const raw = z.string().parse(req.body)
    if (
      !orgs().includes(org) ||
      !validSignature(hookKey(org, provider), raw, String(req.headers['x-signature'] ?? ''))
    )
      return reply.code(401).send({ error: 'Invalid signature' })
    const event = z
      .object({ id: z.string().min(1).max(200), event: z.string(), payload: z.unknown() })
      .parse(JSON.parse(raw))
    const accepted = await tenant(org, (tx) =>
      tx.rows(
        `insert into webhook_inbox(provider_code,event_type,external_event_id,headers,payload)
 values($1,$2,$3,$4,$5) on conflict do nothing returning id`,
        [provider, event.event, event.id, { 'content-type': req.headers['content-type'] }, raw],
      ),
    )
    return { accepted: accepted.length === 1 }
  })
}
