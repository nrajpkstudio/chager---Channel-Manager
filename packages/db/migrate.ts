import { readdir, readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { closePools, migrateAdmin } from './index'
const dir = new URL('./migrations/', import.meta.url)
// MIGRATE_THROUGH stops at an earlier version, so CI can prove an upgrade from the previous schema.
const last = process.env.MIGRATE_THROUGH ?? '\uffff'
await migrateAdmin(async (tx) => {
  await tx.rows('select pg_advisory_xact_lock(935411)')
  await tx.rows('create schema if not exists drizzle')
  await tx.rows(
    'create table if not exists drizzle.applied(name text primary key, checksum text not null)',
  )
  for (const name of (await readdir(dir)).filter((n) => n.endsWith('.sql') && n <= last).sort()) {
    const body = await readFile(new URL(name, dir), 'utf8')
    const checksum = createHash('sha256').update(body).digest('hex')
    const [existing] = await tx.rows<{ checksum: string }>(
      'select checksum from drizzle.applied where name=$1',
      [name],
    )
    if (existing) {
      if (existing.checksum !== checksum) throw Error('Migration changed: ' + name)
      continue
    }
    await tx.db.execute(sql.raw(body))
    await tx.rows('insert into drizzle.applied values ($1,$2)', [name, checksum])
    console.log('Applied', name)
  }
  // The API and worker login gets the restricted role and nothing else.
  const login = URL.parse(process.env.DATABASE_URL ?? '')?.username
  if (process.env.MIGRATION_DATABASE_URL && login)
    await tx.rows("select set_config('app.login',$1,true)", [decodeURIComponent(login)]).then(() =>
      tx.rows(`do $$ begin
        if current_setting('app.login')<>current_user then
          execute format('grant chager_runtime to %I',current_setting('app.login'));
        end if; end $$`),
    )
}).finally(closePools)
