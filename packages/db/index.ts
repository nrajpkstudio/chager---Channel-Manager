import { Pool, types, type PoolClient, type QueryResultRow } from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { z } from 'zod'
import * as schema from './schema'
types.setTypeParser(1082, (value) => value)
export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 55,
  connectionTimeoutMillis: 8000,
  idleTimeoutMillis: 1000,
})
export const demoOrg = 'a1111111-1111-4111-8111-111111111111'
export const orgs = () =>
  (process.env.ORG_IDS || demoOrg).split(',').map((s) => z.uuid().parse(s.trim()))
function context(client: PoolClient, org: string) {
  return {
    org,
    db: drizzle(client, { schema }),
    async rows<T extends QueryResultRow>(sql: string, values: unknown[] = []) {
      return (await client.query<T>(sql, values)).rows
    },
    async one<T extends QueryResultRow>(sql: string, values: unknown[] = []) {
      const result = await client.query<T>(sql, values)
      if (result.rowCount !== 1) throw new Error('Expected one record')
      return result.rows[0]
    },
  }
}
export type Tx = ReturnType<typeof context>
async function transaction<T>(org: string, admin: boolean, run: (tx: Tx) => Promise<T>) {
  z.uuid().parse(org)
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    if (!admin) await client.query('SET LOCAL ROLE chager_runtime')
    // PostgreSQL SET LOCAL doesn't accept bind parameters. true scopes set_config to this transaction.
    await client.query("SELECT set_config('app.current_org_id',$1,true)", [org])
    const result = await run(context(client, org))
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}
export const tenant = <T>(org: string, run: (tx: Tx) => Promise<T>) => transaction(org, false, run)
export const migrateAdmin = <T>(run: (tx: Tx) => Promise<T>, org = demoOrg) =>
  transaction(org, true, run)
