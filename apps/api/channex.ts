import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { channex, RemoteError } from '../../packages/adapters'
import { exclusive, provision } from '../../packages/adapters/provision'
import { audit } from '../../packages/audit'
import { allow } from '../../packages/cache'
import { authorized, deny, managers } from './auth'
import { requireBilling } from './billing'
const prices = [...managers, 'revenue_manager']
interface Property {
  id: string
  name: string
  connected: boolean
  rooms: { id: string; name: string; occupancy: number; units: number; plans: object[] }[]
}
export async function channels(app: FastifyInstance) {
  /** Every property with its room types and rates, for editing them and for connecting channels. */
  app.get('/rooms', async (req) => ({
    channex: channex.ready,
    properties: await authorized(
      req,
      (tx) =>
        tx.rows<Property>(
          `select p.id,p.name,p.city,p.address,p.region,p.postal_code,p.email,p.phone,p.kind,
            exists(select from channex_links l where l.kind='property' and l.local_id=p.id) connected,
            coalesce((select jsonb_agg(jsonb_build_object('id',t.id,'name',t.name,'occupancy',t.max_occupancy,
              'units',(select count(*) from units u where u.unit_type_id=t.id and u.status='active'),
              'plans',(select jsonb_agg(jsonb_build_object('id',r.id,'name',r.name,'price',r.base_price::float,'main',r.is_default) order by r.is_default desc,r.created_at,r.id)
                from rate_plans r where r.unit_type_id=t.id)) order by t.created_at,t.id) from unit_types t where t.property_id=p.id),'[]') rooms
           from properties p order by p.created_at,p.id`,
        ),
      prices,
    ),
  }))
  /** Makes sure the property exists at Channex, then opens the page where its channels are signed in to. */
  app.post('/channex/open', async (req) => {
    const { property } = z.object({ property: z.uuid() }).parse(req.body)
    const who = await authorized(
      req,
      async (tx, user, role, from) => {
        await requireBilling(tx)
        const { missing } = await tx.one<{ missing: boolean }>(
          'select email is null or phone is null or postal_code is null or region is null missing from properties where id=$1',
          [property],
        )
        if (missing) throw deny('Add the contact details of this property first', 409)
        return { org: tx.org, user, role, from }
      },
      managers,
    )
    if (!channex.ready) throw deny('Channel connections are not switched on yet', 409)
    if (!(await allow('channex:open:' + who.org, 30, 600)))
      throw deny('Too many tries. Wait a moment', 429)
    try {
      const done = await exclusive(property, () => provision(who.org, property, channex, true))
      if (!done) throw deny('This property is being set up. Try again in a moment', 409)
      const { hotel, fresh } = done.value
      if (fresh)
        await authorized(req, (tx) =>
          audit(tx, { ...who.from, actor: who.user, action: 'connect', target: property }),
        )
      // Channex only needs to know that it is one of our people, not who.
      return { url: await channex.session(hotel, 'Guestfrom ' + who.role) }
    } catch (e) {
      if (!(e instanceof RemoteError)) throw e
      if (e.status === 422) throw deny('Channex did not accept the details: ' + (e.detail ?? ''), 409)
      throw deny('Channex is not answering. Try again in a moment', 503)
    }
  })
}
