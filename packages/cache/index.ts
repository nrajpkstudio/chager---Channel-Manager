import { Redis } from 'ioredis'
import { log, reason } from '../log'
let client: Redis | undefined
export const redisUrl = () => process.env.REDIS_URL ?? 'redis://localhost:6379'
export function cache() {
  if (client) return client
  client = new Redis(redisUrl(), {
    keyPrefix: 'guestfrom:',
    maxRetriesPerRequest: 1,
    connectTimeout: 3000,
    commandTimeout: 3000,
    lazyConnect: true,
  })
  client.on('error', (e) => log('error', 'redis_unavailable', reason(e)))
  return client
}
export async function closeCache() {
  const open = client
  client = undefined
  if (open && open.status !== 'wait') await open.quit().catch(() => open.disconnect())
}
/** Counts a hit in a fixed window shared by every instance and reports whether it is still allowed. */
export async function allow(name: string, max: number, seconds: number) {
  const count = Number(
    await cache().eval(
      "local n=redis.call('INCR',KEYS[1]) if n==1 then redis.call('EXPIRE',KEYS[1],ARGV[1]) end return n",
      1,
      'limit:' + name,
      seconds,
    ),
  )
  return count <= max
}
export const put = (name: string, value: object, seconds: number) =>
  cache().set(name, JSON.stringify(value), 'EX', seconds)
export async function peek(name: string): Promise<unknown> {
  const value = await cache().get(name)
  return value === null ? null : JSON.parse(value)
}
/** Reads and deletes in one step, so a value can be used only once across all instances. */
export async function take(name: string): Promise<unknown> {
  const value = await cache().getdel(name)
  return value === null ? null : JSON.parse(value)
}
/** True the first time a name is seen within the window. */
export const once = async (name: string, seconds: number) =>
  (await cache().set('once:' + name, '1', 'EX', seconds, 'NX')) === 'OK'
