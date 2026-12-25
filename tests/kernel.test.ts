import { it, expect } from 'vitest'
import { tenant } from '../packages/db'
import { fixture } from './fixture'
import { encrypt, decrypt } from '../packages/security'
it('50 concurrent transactions yield one booking and 49 SQLSTATE 23P01 conflicts', async () => {
  const f = await fixture()
  try {
    const results = await Promise.allSettled(
      Array.from({ length: 50 }, () =>
        tenant(f.org, (t) =>
          t.rows(
            "insert into reservations(property_id,unit_type_id,assigned_unit_id,channel_code,status,stay_range,guest_first_name,total_amount) values ($1,$2,$3,'direct','confirmed','[2030-01-01,2030-01-04)','Ada',500)",
            [f.property, f.type, f.rooms[0]],
          ),
        ),
      ),
    )
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter((r) => r.status === 'rejected' && r.reason.code === '23P01')).toHaveLength(49)
  } finally {
    await f.cleanup()
  }
}, 20000)
it('unfiltered reads and forged writes obey RLS across pooled transactions', async () => {
  const a = await fixture(),
    b = await fixture()
  try {
    for (const f of [a, b, a]) {
      const rows = await tenant(f.org, (t) => t.rows('select id from units'))
      expect(rows).toEqual([{ id: f.rooms[0] }])
    }
    await expect(
      tenant(b.org, (t) =>
        t.rows("insert into audit_events(organization_id,actor,action) values($1,'b','x')", [a.org]),
      ),
    ).rejects.toMatchObject({ code: '42501' })
    await expect(
      tenant(b.org, (t) =>
        t.rows("insert into units(unit_type_id,unit_number) values($1,'new')", [a.type]),
      ),
    ).rejects.toMatchObject({ code: '23503' })
  } finally {
    await a.cleanup()
    await b.cleanup()
  }
})
it('envelope keys are unique, authenticated and tenant bound', async () => {
  const data = { token: 'test' },
    a = await encrypt(data, 'a'),
    b = await encrypt(data, 'a')
  expect(a.wrapped).not.toBe(b.wrapped)
  expect(await decrypt(a, 'a')).toEqual(data)
  await expect(decrypt(a, 'b')).rejects.toThrow()
  await expect(decrypt({ ...a, blob: b.blob }, 'a')).rejects.toThrow()
})
