import { Readable } from 'node:stream'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { quote } from '../../packages/ari-engine'
import { audit } from '../../packages/audit'
import { once } from '../../packages/cache'
import { tenant } from '../../packages/db'
import { authorized, managers } from './auth'
const desk = [...managers, 'front_desk']
const page = z.object({
  before: z
    .string()
    .regex(/^[\d :.+T-]+_[0-9a-f-]{36}$/)
    .optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
})
const cursor = (before?: string) => (before ? before.split('_') : [null, null])
const columns = [
  'created_at',
  'actor',
  'action',
  'target_id',
  'ip',
  'user_agent',
  'before',
  'after',
  'detail',
] as const
type Event = Record<(typeof columns)[number], unknown> & { stamp: string; id: string }
/** Spreadsheets run cells that start like a formula, so those are defused. */
export function cell(value: unknown) {
  const text =
    value === null || value === undefined
      ? ''
      : value instanceof Date
        ? value.toISOString()
        : typeof value === 'object'
          ? JSON.stringify(value)
          : String(value)
  const safe = /^[=+\-@\t\r]/.test(text) ? "'" + text : text
  return /[",\n\r]/.test(safe) ? '"' + safe.replaceAll('"', '""') + '"' : safe
}
export async function history(app: FastifyInstance) {
  app.get('/inbox', async (req) => {
    const { before, limit } = page.parse(req.query),
      [stamp, id] = cursor(before)
    return authorized(
      req,
      async (tx) => {
        const conversations = await tx.rows<{ cursor: string }>(
          `select r.id booking,r.guest_first_name guest,r.channel_code channel,r.status,lower(r.stay_range) start,upper(r.stay_range) "end",
            last.body,last.sender,last.scheduled_at sent,last.unread,last.scheduled_at::text||'_'||r.id cursor
           from reservations r join lateral (select m.body,m.sender,m.scheduled_at,(select count(*)::int from messages u where u.reservation_id=r.id and u.status='unread') unread
             from messages m where m.reservation_id=r.id order by m.scheduled_at desc,m.id desc limit 1) last on true
           where $1::timestamptz is null or (last.scheduled_at,r.id)<($1::timestamptz,$2::uuid) order by last.scheduled_at desc,r.id desc limit $3`,
          [stamp, id, limit],
        )
        return {
          conversations,
          next: conversations.length === limit ? conversations.at(-1)?.cursor : null,
        }
      },
      desk,
    )
  })
  app.get('/inbox/:booking', async (req) => {
    const { booking } = z.object({ booking: z.uuid() }).parse(req.params)
    const { before, limit } = page.parse(req.query),
      [stamp, id] = cursor(before)
    return authorized(
      req,
      async (tx, user, _role, from) => {
        const messages = await tx.rows<{ cursor: string }>(
          `select id,body,sender,status,scheduled_at sent,attachment,attempts,scheduled_at::text||'_'||id cursor from messages
           where reservation_id=$1 and ($2::timestamptz is null or (scheduled_at,id)<($2::timestamptz,$3::uuid)) order by scheduled_at desc,id desc limit $4`,
          [booking, stamp, id, limit],
        )
        if (messages.length)
          await audit(tx, { ...from, actor: user, action: 'conversation_read', target: booking })
        return { messages, next: messages.length === limit ? messages.at(-1)?.cursor : null }
      },
      desk,
    )
  })
  app.post('/quote', async (req) => {
    const input = z
      .object({
        unit: z.uuid(),
        start: z.iso.date(),
        end: z.iso.date(),
        adults: z.number().int().min(1).optional(),
        children: z.number().int().min(0).optional(),
      })
      .parse(req.body)
    return authorized(
      req,
      async (tx) => {
        const u = await tx.one<{ type: string; plan: string }>(
          'select u.unit_type_id type,p.id plan from units u join rate_plans p on p.unit_type_id=u.unit_type_id and p.is_default where u.id=$1',
          [input.unit],
        )
        return quote(tx, { ...input, ...u })
      },
      desk,
    )
  })
  /** Everything a person needs to decide between retry and quarantine, without guest payloads. */
  app.get('/failures', async (req) =>
    authorized(
      req,
      async (tx) => ({
        deliveries: await tx.rows(
          `select d.id,d.status,d.start_date start,d.end_date "end",d.attempts,d.http_status code,d.last_error error,d.updated_at stamp,t.name room,c.channel_code channel
           from ari_deliveries d join unit_types t on t.id=d.unit_type_id left join channel_connections c on c.id=d.channel_connection_id
           where d.resolved_at is null and d.status in ('failed','quarantined','unmapped','disabled') order by d.updated_at desc limit 200`,
        ),
        webhooks: await tx.rows(
          `select id,provider_code provider,event_type event,status,attempts,error_message error,created_at stamp from webhook_inbox
           where status in ('failed','quarantined') order by created_at desc limit 200`,
        ),
        drift: await tx.rows(
          `select d.kind,d.subject,d.day,d.local,d.remote,d.created_at stamp,c.channel_code channel from drift_reports d join channel_connections c on c.id=d.channel_connection_id
           order by d.created_at desc limit 200`,
        ),
      }),
      [...managers, 'revenue_manager'],
    ),
  )
  app.get('/audit/export', async (req, reply) => {
    const { format, from, to } = z
      .object({
        format: z.enum(['jsonl', 'csv']).default('jsonl'),
        from: z.iso.date().default('2000-01-01'),
        to: z.iso.date().default('2999-01-01'),
      })
      .parse(req.query)
    const org = await authorized(
      req,
      async (tx, user, _role, source) => {
        await audit(tx, { ...source, actor: user, action: 'audit_export', detail: { format, from, to } })
        return tx.org
      },
      managers,
    )
    async function* lines() {
      if (format === 'csv') yield columns.join(',') + '\n'
      let last: [string, string] = [from, '00000000-0000-0000-0000-000000000000']
      // Short transactions per page, so a long export never holds a connection or a snapshot open.
      for (;;) {
        const rows = await tenant(org, (tx) =>
          tx.rows<Event>(
            `select *,created_at::text stamp from audit_events where (created_at,id)>($1::timestamptz,$2::uuid) and created_at<$3::date+1 order by created_at,id limit 1000`,
            [...last, to],
          ),
        )
        for (const row of rows)
          yield format === 'csv'
            ? columns.map((c) => cell(row[c])).join(',') + '\n'
            : JSON.stringify(Object.fromEntries(columns.map((c) => [c, row[c]]))) + '\n'
        const end = rows.at(-1)
        if (!end || rows.length < 1000) return
        last = [end.stamp, end.id]
      }
    }
    return reply
      .type(format === 'csv' ? 'text/csv; charset=utf-8' : 'application/x-ndjson')
      .header('Content-Disposition', `attachment; filename="audit.${format}"`)
      .send(Readable.from(lines()))
  })
}
/** The dashboard reloads constantly, so one entry per person per hour is enough to show who had access. */
export const noteRead = (org: string, user: string) => once(['read', org, user].join(':'), 3600)
