import { afterEach, expect, it, vi } from 'vitest'
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { createServer, type AddressInfo } from 'node:net'
import { fixture } from './fixture'
import { migrateAdmin, tenant } from '../packages/db'
import { redisUrl } from '../packages/cache'

afterEach(() => vi.unstubAllEnvs())
const freePort = () =>
  new Promise<number>((resolve) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo
      server.close(() => resolve(port))
    })
  })
/** Builds a service, then starts the built file as production would, on a login that owns nothing. */
async function boot(service: 'api' | 'worker', org: string) {
  execFileSync('pnpm', ['--filter', service, 'build'], { stdio: 'pipe' })
  const role = 'boot_' + randomUUID().replaceAll('-', '').slice(0, 12),
    password = randomBytes(12).toString('hex')
  await migrateAdmin((tx) =>
    tx.rows(`create role ${role} login password '${password}' in role chager_runtime`),
  )
  const database = new URL(String(process.env.DATABASE_URL))
  database.username = role
  database.password = password
  const port = await freePort()
  const env = {
    NODE_ENV: 'production' as const,
    SESSION_KEY: randomBytes(32).toString('base64'),
    WEBHOOK_SECRET: randomBytes(32).toString('base64'),
    ORG_IDS: org,
    DATABASE_URL: database.href,
    REDIS_URL: redisUrl(),
    ALLOW_LOOPBACK_SERVICES: '1',
    KMS_MODE: 'aws',
    KMS_KEY_ID: 'alias/not-called-in-this-test',
    APP_ORIGIN: 'https://app.example.com',
    API_PORT: String(port),
    WORKER_HEALTH_PORT: String(port),
  }
  const child = spawn('node', ['--enable-source-maps', `apps/${service}/dist/main.js`], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
  })
  let output = ''
  child.stdout.on('data', (chunk) => (output += chunk))
  child.stderr.on('data', (chunk) => (output += chunk))
  const exit = new Promise<number | null>((resolve) => child.on('exit', resolve))
  const url = 'http://127.0.0.1:' + port
  await vi.waitFor(async () => expect((await fetch(url + '/readyz')).status, output).toBe(200), {
    timeout: 15000,
    interval: 100,
  })
  return {
    url,
    env,
    stop: async () => {
      child.kill('SIGTERM')
      return { code: await exit, output }
    },
    clean: async () => {
      child.kill('SIGKILL')
      await exit
      await migrateAdmin((tx) => tx.rows('drop role ' + role))
    },
  }
}
it('P11 the built API serves in production and drains live streams on SIGTERM', async () => {
  const f = await fixture()
  const api = await boot('api', f.org)
  try {
    vi.stubEnv('SESSION_KEY', api.env.SESSION_KEY)
    const { issue } = await import('../apps/api/auth')
    await tenant(f.org, (tx) =>
      tx.rows("insert into organization_members(user_id,role) values('boss','owner')"),
    )
    const { token } = issue({ user: 'boss', org: f.org })
    expect((await fetch(api.url + '/healthz')).status).toBe(200)
    expect((await fetch(api.url + '/workspace')).status).toBe(401)
    const live = await fetch(api.url + '/events', { headers: { authorization: 'Bearer ' + token } })
    expect(live.status).toBe(200)
    const stopped = api.stop()
    expect(await live.text()).toContain('data: {')
    const { code, output } = await stopped
    expect(code).toBe(0)
    expect(output).toContain('api_stopped')
  } finally {
    await api.clean()
    await f.cleanup()
  }
}, 40000)
it('P11 the built worker reports ready, finishes its work and exits cleanly', async () => {
  const f = await fixture()
  const worker = await boot('worker', f.org)
  try {
    expect(await (await fetch(worker.url + '/readyz')).json()).toEqual({
      ok: true,
      database: true,
      redis: true,
      stalled: 0,
    })
    const { code, output } = await worker.stop()
    expect(code).toBe(0)
    expect(output).toContain('worker_stopped')
    expect(output).not.toContain('worker_task_failed')
  } finally {
    await worker.clean()
    await f.cleanup()
  }
}, 40000)
