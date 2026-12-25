import { NodeSDK } from '@opentelemetry/sdk-node'
import Stripe from 'stripe'
import webpush from 'web-push'
import { orgs, tenant, pool } from '../../packages/db'
import { distribution } from './sync'
import { processInbox, reconcile, sendMessages } from './inbox'
const sdk = process.env.OTEL_EXPORTER_OTLP_ENDPOINT ? new NodeSDK() : undefined
sdk?.start()
const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null
async function meter(org: string) {
  if (!stripe) return
  const row = await tenant(org, (t) =>
    t.one<{ customer: string | null; value: string }>(
      "select stripe_customer_id customer,(select count(*) from units where status='active')::text as value from organizations",
    ),
  )
  if (row.customer)
    await stripe.billing.meterEvents.create({
      event_name: 'active_units',
      payload: { stripe_customer_id: row.customer, value: row.value },
      identifier: org + '-' + new Date().toISOString().slice(0, 10),
    })
}
if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY && process.env.VAPID_SUBJECT)
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT,
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY,
  )
async function notify(org: string) {
  if (!process.env.VAPID_PRIVATE_KEY) return
  await tenant(org, async (tx) => {
    const pending = await tx.rows<{ id: string }>(
      "select id from reservations r where status='confirmed' and created_at>now()-interval '10 minutes' and not exists(select from audit_events a where a.action='notified' and a.detail->>'id'=r.id::text) for update skip locked",
    )
    if (!pending.length) return
    const subscriptions = await tx.rows<{ subscription: webpush.PushSubscription }>(
      'select subscription from subscriptions',
    )
    for (const s of subscriptions)
      await webpush.sendNotification(s.subscription, 'New reservation received').catch(async (e) => {
        if (e.statusCode === 410)
          await tx.rows('delete from subscriptions where endpoint=$1', [s.subscription.endpoint])
        else throw e
      })
    for (const row of pending)
      await tx.rows("insert into audit_events(actor,action,detail) values('worker','notified',$1)", [
        row,
      ])
  })
}
const timers: NodeJS.Timeout[] = []
function periodic(ms: number, action: () => Promise<unknown>, immediate = true) {
  let busy = false
  async function run() {
    if (busy) return
    busy = true
    try {
      await action()
    } catch (e) {
      console.error(e instanceof Error ? e.message : 'Worker failed')
    } finally {
      busy = false
    }
  }
  if (immediate) void run()
  timers.push(setInterval(run, ms))
}
const workers = orgs().map((org) => {
  const worker = distribution(org)
  periodic(500, worker.poll)
  periodic(300, async () => {
    for (let i = 0; i < 20 && (await processInbox(org)); i++) continue
  })
  periodic(1500, () => sendMessages(org))
  periodic(3000, () => notify(org))
  periodic(21600000, () => reconcile(org), false)
  periodic(86400000, () => meter(org))
  return worker
})
console.log('Distribution active for', workers.length, 'tenants')
async function close() {
  timers.forEach(clearInterval)
  await Promise.all(workers.map((w) => w.close()))
  await sdk?.shutdown()
  await pool.end()
}
process.once('SIGINT', close)
process.once('SIGTERM', close)
