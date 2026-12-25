import { buildApi } from './server'
import { pool } from '../../packages/db'
const app = buildApi()
await app.listen({
  port: Number(process.env.API_PORT ?? 4000),
  host: process.env.API_HOST ?? '127.0.0.1',
})
console.log('Chager API on', app.server.address())
async function close() {
  await app.close()
  await pool.end()
}
process.once('SIGTERM', close)
process.once('SIGINT', close)
