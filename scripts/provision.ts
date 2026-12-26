import { z } from 'zod'
import { canonical, createInvite, deliverInvite } from '../apps/api/invite'
import { tenant, pool } from '../packages/db'
const config = z
  .object({
    ORG_ID: z.uuid(),
    ORG_NAME: z.string().min(1),
    ORG_SLUG: z.string().regex(/^[a-z0-9-]+$/),
    OWNER_ID: z.string().min(1).optional(),
    OWNER_EMAIL: z.string().trim().pipe(z.email()).transform(canonical).optional(),
    STRIPE_CUSTOMER_ID: z.string().optional(),
  })
  .refine((c) => !c.OWNER_ID !== !c.OWNER_EMAIL, 'Set either OWNER_EMAIL or OWNER_ID')
  .parse(process.env)
const owner = config.OWNER_EMAIL ?? config.OWNER_ID
try {
  const invite = await tenant(config.ORG_ID, async (tx) => {
    await tx.rows('insert into organizations(id,name,slug,stripe_customer_id) values($1,$2,$3,$4)', [
      config.ORG_ID,
      config.ORG_NAME,
      config.ORG_SLUG,
      config.STRIPE_CUSTOMER_ID,
    ])
    await tx.rows("insert into audit_events(actor,action) values($1,'organization_created')", [owner])
    if (config.OWNER_EMAIL)
      return createInvite(tx, { user: config.OWNER_EMAIL, role: 'owner', by: 'provision' })
    await tx.rows("insert into organization_members(user_id,role) values($1,'owner')", [owner])
  })
  if (invite) {
    const { emailed, link } = await deliverInvite(invite)
    console.log(emailed ? 'Invitation emailed to the owner.' : 'Send this link to the owner: ' + link)
  }
} finally {
  await pool.end()
}
