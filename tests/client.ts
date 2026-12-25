import { vi } from 'vitest'
import { tenant } from '../packages/db'
/** An API instance with real sessions for the given roles in one organization. */
export async function client(org: string, roles: Record<string, string>) {
  vi.stubEnv('AUTH_USERS', '[]')
  const { buildApi } = await import('../apps/api/server')
  const { issue } = await import('../apps/api/auth')
  const app = buildApi()
  await tenant(org, async (tx) => {
    for (const [user, role] of Object.entries(roles))
      await tx.rows('insert into organization_members(user_id,role) values($1,$2)', [user, role])
  })
  const tokens = Object.fromEntries(Object.keys(roles).map((user) => [user, issue({ user, org }).token]))
  const headers = (user: string) => ({ authorization: 'Bearer ' + tokens[user] })
  return {
    app,
    tokens,
    get: (user: string, url: string) => app.inject({ url, headers: headers(user) }),
    post: (user: string, url: string, payload: object, extra: Record<string, string> = {}) =>
      app.inject({
        method: 'POST',
        url,
        payload,
        headers: { 'x-guestfrom': '1', ...headers(user), ...extra },
      }),
    close: async () => {
      await app.close()
      vi.unstubAllEnvs()
    },
  }
}
