import '../../packages/config/api'
import { buildApi } from './server'
import { closeCache } from '../../packages/cache'
import { closePools, enforceRuntimeRole } from '../../packages/db'
import { log } from '../../packages/log'
await enforceRuntimeRole()
const app = buildApi()
await app.listen({
  port: Number(process.env.API_PORT ?? 4000),
  host: process.env.API_HOST ?? '127.0.0.1',
})
log('info', 'api_ready', { listening: app.server.address() })
let closing = false
async function close(signal: string) {
  if (closing) return
  closing = true
  log('info', 'api_draining', { signal })
  setTimeout(() => process.exit(1), 25000).unref()
  await app.close()
  await Promise.all([closePools(), closeCache()])
  log('info', 'api_stopped')
}
process.on('SIGTERM', close)
process.on('SIGINT', close)
