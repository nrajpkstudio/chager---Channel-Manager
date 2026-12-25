import { randomUUID } from 'node:crypto'
import { tenant, migrateAdmin } from '../packages/db'
import { organizations, properties, types, units, plans } from '../packages/db/schema'
export async function fixture(count = 1) {
  const org = randomUUID(),
    property = randomUUID(),
    type = randomUUID(),
    plan = randomUUID(),
    rooms = Array.from({ length: count }, () => randomUUID())
  await tenant(org, async ({ db }) => {
    await db.insert(organizations).values({ id: org, name: 'Test hotel', slug: org })
    await db
      .insert(properties)
      .values({ id: property, name: 'Harbor', address: '1 Lane', city: 'Portland', country_code: 'US' })
    await db.insert(types).values({ id: type, property_id: property, name: 'Deluxe' })
    await db
      .insert(units)
      .values(rooms.map((id, i) => ({ id, unit_type_id: type, unit_number: String(i + 1) })))
    await db.insert(plans).values({ id: plan, name: 'Flexible', unit_type_id: type, is_default: true })
  })
  return {
    org,
    property,
    type,
    plan,
    rooms,
    cleanup: () =>
      migrateAdmin((t) => t.rows('delete from organizations where id=$1 and slug=$2', [org, org]), org),
  }
}
