import { z } from 'zod'
import { tenant, pool } from '../packages/db'
const config = z
  .object({
    ORG_ID: z.uuid(),
    ORG_NAME: z.string().min(1),
    ORG_SLUG: z.string().regex(/^[a-z0-9-]+$/),
    OWNER_ID: z.string().min(1),
    STRIPE_CUSTOMER_ID: z.string().optional(),
  })
  .parse(process.env)
await tenant(config.ORG_ID, async (tx) => {
  await tx.rows('insert into organizations(id,name,slug,stripe_customer_id) values($1,$2,$3,$4)', [
    config.ORG_ID,
    config.ORG_NAME,
    config.ORG_SLUG,
    config.STRIPE_CUSTOMER_ID,
  ])
  await tx.rows("insert into organization_members(user_id,role) values($1,'owner')", [config.OWNER_ID])
  await tx.rows("insert into audit_events(actor,action) values($1,'organization_created')", [
    config.OWNER_ID,
  ])
}).finally(() => pool.end())
