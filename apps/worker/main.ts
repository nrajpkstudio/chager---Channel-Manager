import '../../packages/config/worker'
import { createServer } from 'node:http'
import { NodeSDK } from '@opentelemetry/sdk-node'
import Stripe from 'stripe'
import { cache, closeCache, once } from '../../packages/cache'
import { production } from '../../packages/config'
import { closePools, enforceRuntimeRole, pool, tenant } from '../../packages/db'
import { log, reason } from '../../packages/log'
import { collect, processInbox, reconcile, sendMessages } from './inbox'
import { channex } from '../../packages/adapters'
import { refresh } from '../../packages/adapters/provision'
import { expireHolds, extendSchedules, night, signals } from './lifecycle'
import { notify, vapid } from './notify'
import { distribution } from './sync'
import { serveNew } from './tenants'
await enforceRuntimeRole()
const sdk = process.env.OTEL_EXPORTER_OTLP_ENDPOINT ? new NodeSDK() : undefined
sdk?.start()
const stripe = process.env.STRIPE_SECRET_KEY
  ? new Stripe(process.env.STRIPE_SECRET_KEY, { timeout: 10000, maxNetworkRetries: 2 })
  : null
async function meter(org: string) {
  if (!stripe) return
  const row = await tenant(org, (t) =>
    t.one<{ customer: string | null; value: string }>(
      "select stripe_customer_id customer,(select count(*) from units where status='active')::text as value from organizations",
    ),
  )
  // The day is part of the identifier, so restarts and extra workers never bill a day twice.
  if (row.customer)
    await stripe.billing.meterEvents.create({
      event_name: 'active_units',
      payload: { stripe_customer_id: row.customer, value: row.value },
      identifier: org + '-' + new Date().toISOString().slice(0, 10),
    })
}
/** Runs long jobs on schedule across restarts and instances. A failed run gives its turn back. */
async function scheduled(name: string, seconds: number, action: () => Promise<unknown>) {
  if (!(await once(name, seconds))) return
  try {
    await action()
  } catch (e) {
    await cache().del('once:' + name)
    throw e
  }
}
const timers: NodeJS.Timeout[] = [],
  running = new Set<Promise<void>>(),
  beats = new Map<string, number>()
function periodic(name: string, ms: number, action: () => Promise<unknown>) {
  let busy = false
  async function run() {
    if (busy) return
    busy = true
    try {
      await action()
      beats.set(name, Date.now())
    } catch (e) {
      log('error', 'worker_task_failed', { task: name, ...reason(e) })
    } finally {
      busy = false
    }
  }
  const start = () => {
    const task = run().finally(() => running.delete(task))
    running.add(task)
  }
  start()
  timers.push(setInterval(start, ms))
}
let draining = false
const push = vapid()
const served = new Set<string>(),
  workers: ReturnType<typeof distribution>[] = []
function serve(org: string) {
  const worker = distribution(org)
  beats.set('dispatch:' + org, Date.now())
  beats.set('inbox:' + org, Date.now())
  periodic('dispatch:' + org, 500, worker.poll)
  periodic('inbox:' + org, 300, async () => {
    for (let i = 0; i < 20 && !draining && (await processInbox(org)); i++) continue
  })
  periodic('messages:' + org, 1500, () => sendMessages(org))
  if (push) periodic('notify:' + org, 3000, () => notify(org))
  periodic('holds:' + org, 30000, () => expireHolds(org))
  periodic('signals:' + org, 60000, async () => log('info', 'signals', { org, ...(await signals(org)) }))
  periodic('rules:' + org, 600000, () => scheduled('rules:' + org, 86400, () => extendSchedules(org)))
  // A full send is allowed once a day, while the hotel is quiet. Everything else goes out as it changes.
  periodic('reconcile:' + org, 600000, async () => {
    if (await night(org)) await scheduled('reconcile:' + org, 72000, () => reconcile(org))
  })
  if (channex.ready) periodic('rooms:' + org, 20000, () => refresh(org))
  periodic('meter:' + org, 3600000, () => scheduled('meter:' + org, 43200, () => meter(org)))
  workers.push(worker)
}
await serveNew(served, serve)
// Bookings normally arrive by themselves. This finds any whose notice was lost.
if (channex.ready)
  periodic('feed', 60000, async () => {
    if (await once('channex:feed', 230)) await collect([...served])
  })
// A workspace that has just signed up starts syncing without a restart.
if (process.env.ORG_IDS === 'all')
  periodic('tenants', 15000, async () => {
    if (draining) return
    const added = await serveNew(served, (org) => !draining && serve(org))
    if (added) log('info', 'tenants_added', { added, tenants: workers.length })
  })
/** Ready means the stores answer and the two loops that carry bookings have both finished lately. */
async function ready() {
  const works = (check: Promise<unknown>) =>
    check.then(
      () => true,
      () => false,
    )
  const [database, redis] = await Promise.all([works(pool.query('select 1')), works(cache().ping())])
  const stalled = [...beats].filter(
    ([name, at]) => /^(dispatch|inbox):/.test(name) && Date.now() - at > 120000,
  ).length
  return { ok: database && redis && !stalled && !draining, database, redis, stalled }
}
const health = createServer((req, res) => {
  const reply = (code: number, body: object) =>
    res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
  if (req.url === '/healthz') return reply(200, { ok: true })
  if (req.url === '/readyz') return void ready().then((r) => reply(r.ok ? 200 : 503, r))
  reply(404, { error: 'Not found' })
})
health.on('error', (e) => {
  log('error', 'health_server_failed', reason(e))
  if (production()) process.exit(1)
})
health.listen(
  Number(process.env.WORKER_HEALTH_PORT ?? 4001),
  process.env.WORKER_HEALTH_HOST ?? '127.0.0.1',
)
log('info', 'worker_ready', { tenants: workers.length })
async function close(signal: string) {
  if (draining) return
  draining = true
  log('info', 'worker_draining', { signal })
  setTimeout(() => process.exit(1), 25000).unref()
  timers.forEach(clearInterval)
  // The active push and every task already started finish before their connections go away.
  await Promise.all([...running, ...workers.map((w) => w.close())])
  await sdk?.shutdown().catch((e) => log('warn', 'telemetry_shutdown_failed', reason(e)))
  health.close()
  await Promise.all([closePools(), closeCache()])
  log('info', 'worker_stopped')
}
process.on('SIGINT', close)
process.on('SIGTERM', close)
