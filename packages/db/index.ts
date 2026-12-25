import { AsyncLocalStorage } from 'node:async_hooks'
import { Pool, types, type PoolClient, type QueryResultRow } from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { z } from 'zod'
import { demoOrg, production } from '../config'
import { log, reason } from '../log'
import * as schema from './schema'
export { demoOrg }
types.setTypeParser(1082, (value) => value)
const size = z.coerce.number().int().min(1).max(100).default(10)
export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: size.parse(process.env.DB_POOL_MAX),
  connectionTimeoutMillis: 8000,
  idleTimeoutMillis: 10000,
  statement_timeout: 5000,
  lock_timeout: 2000,
  idle_in_transaction_session_timeout: 10000,
})
pool.on('error', (e) => log('error', 'database_connection_lost', reason(e)))
let admin: Pool | undefined
// Schema changes run on their own login. It is never opened by the API or worker.
const owner = () =>
  (admin ??= new Pool({
    connectionString: process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL,
    max: 2,
    connectionTimeoutMillis: 8000,
    idleTimeoutMillis: 1000,
  }))
export async function closePools() {
  await Promise.all([pool.end(), admin?.end()])
}
const everyone = () => process.env.ORG_IDS === 'all'
function listed() {
  const ids = process.env.ORG_IDS
  if (!ids && production()) throw Error('ORG_IDS is required')
  return (ids || demoOrg).split(',').map((s) => z.uuid().parse(s.trim()))
}
const allowed = (org: string) => org !== demoOrg || !production()
/** The workspaces this deployment serves: a fixed list, or every one there is right now. */
export async function orgs() {
  if (!everyone()) return listed()
  const rows = await transaction('', pool, true, (tx) =>
    tx.rows<{ id: string }>('select list_tenants() id'),
  )
  return rows.map((r) => r.id).filter(allowed)
}
export async function serves(org: string) {
  if (!everyone()) return listed().includes(org)
  return (
    allowed(org) && (await tenant(org, (tx) => tx.rows('select id from organizations'))).length === 1
  )
}
function context(client: PoolClient, org: string) {
  return {
    org,
    db: drizzle(client, { schema }),
    async rows<T extends QueryResultRow>(sql: string, values: unknown[] = []) {
      return (await client.query<T>(sql, values)).rows
    },
    async one<T extends QueryResultRow>(sql: string, values: unknown[] = []) {
      const result = await client.query<T>(sql, values)
      if (!result.rowCount) throw Object.assign(Error('Record not found'), { statusCode: 404 })
      if (result.rowCount > 1) throw Error('Expected one record')
      return result.rows[0]
    },
  }
}
export type Tx = ReturnType<typeof context>
const open = new AsyncLocalStorage<boolean>()
export function assertNoTransaction() {
  if (open.getStore()) throw Error('Network calls are not allowed inside a database transaction')
}
async function transaction<T>(org: string, from: Pool, runtime: boolean, run: (tx: Tx) => Promise<T>) {
  const client = await from.connect()
  let broken: Error | undefined
  try {
    await client.query('BEGIN')
    if (runtime) await client.query('SET LOCAL ROLE chager_runtime')
    // PostgreSQL SET LOCAL doesn't accept bind parameters. true scopes set_config to this transaction.
    await client.query("SELECT set_config('app.current_org_id',$1,true)", [org])
    const result = await open.run(true, () => run(context(client, org)))
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK').catch((e: Error) => (broken = e))
    throw error
  } finally {
    client.release(broken)
  }
}
export const tenant = <T>(org: string, run: (tx: Tx) => Promise<T>) =>
  transaction(z.uuid().parse(org), pool, true, run)
export const migrateAdmin = <T>(run: (tx: Tx) => Promise<T>, org = demoOrg) =>
  transaction(z.uuid().parse(org), owner(), false, run)
export type Credential = {
  organization_id: string
  user_id: string
  salt: string
  hash: string
  otp: unknown
}
/** The one lookup that happens before a tenant is known. No tenant is set, so row security hides everything else. */
export const findCredential = (user: string) =>
  transaction('', pool, true, (tx) =>
    tx.rows<Credential>('select * from find_credential($1)', [user]),
  ).then((rows) => rows[0])
export async function runtimeRoleProblems() {
  const { rows } = await pool.query<{
    superuser: boolean
    bypass: boolean
    owns: boolean
    member: boolean
  }>(
    `select r.rolsuper superuser,r.rolbypassrls bypass,
      exists(select from pg_class c where c.relnamespace='public'::regnamespace and c.relkind='r' and pg_has_role(r.oid,c.relowner,'usage')) owns,
      pg_has_role(r.oid,'chager_runtime','member') member from pg_roles r where r.rolname=current_user`,
  )
  const [role] = rows
  return [
    role.superuser && 'DATABASE_URL must not be a superuser',
    role.bypass && 'DATABASE_URL must not bypass row security',
    role.owns && 'DATABASE_URL must not own the tables; use MIGRATION_DATABASE_URL for schema changes',
    !role.member && 'DATABASE_URL must be a member of chager_runtime',
  ].filter((p) => p !== false)
}
/** Production refuses to serve on a login that could sidestep tenant isolation. */
export async function enforceRuntimeRole() {
  if (!production()) return
  const problems = await runtimeRoleProblems()
  if (!problems.length) return
  for (const problem of problems) console.error('Refusing to start: ' + problem)
  process.exit(1)
}
