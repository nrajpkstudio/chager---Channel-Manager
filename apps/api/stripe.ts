import Stripe from 'stripe'
import Decimal from 'decimal.js'
import { alert, audit } from '../../packages/audit'
import { orgs, serves, tenant, type Tx } from '../../packages/db'
import { deny } from './auth'
const whole = new Set('BIF CLP DJF GNF JPY KMF KRW MGA PYG RWF VND VUV XAF XOF XPF'.split(' '))
const thousandths = new Set('BHD JOD KWD OMR TND'.split(' '))
/** Stripe's own minor units, which differ from ISO for a few currencies. */
export const stripeDigits = (currency: string) =>
  whole.has(currency.toUpperCase()) ? 0 : thousandths.has(currency.toUpperCase()) ? 3 : 2
export const toMinor = (amount: Decimal.Value, currency: string) =>
  new Decimal(amount)
    .mul(Decimal.pow(10, stripeDigits(currency)))
    .round()
    .toNumber()
const toMajor = (amount: number, currency: string) =>
  new Decimal(amount).div(Decimal.pow(10, stripeDigits(currency))).toFixed(2)
const reference = (value: string | { id: string } | null | undefined) =>
  typeof value === 'string' ? value : value?.id
/** Finds the tenant an event is about. A named tenant still has to be one this deployment serves. */
async function locate(named: string | undefined, matches: (tx: Tx) => Promise<unknown[]>) {
  const known = !named ? await orgs() : (await serves(named)) ? [named] : []
  for (const org of known) if ((await tenant(org, matches)).length) return org
}
/** What the guest has actually paid, derived from the ledger so a repeated event changes nothing. */
async function settlePayments(tx: Tx, reservation: string) {
  const r = await tx.one<{ paid: string; total: string; status: string }>(
    `update reservations set amount_paid=(select coalesce(sum(amount-refunded),0) from payments where reservation_id=$1 and status in ('paid','disputed') and currency=reservations.currency),updated_at=now()
     where id=$1 returning amount_paid paid,total_amount total,status`,
    [reservation],
  )
  if (new Decimal(r.paid).gt(r.total) || (r.status === 'cancelled' && Number(r.paid) > 0))
    await alert(
      tx,
      'normal',
      'payment_review',
      reservation,
      'More has been paid than this stay owes. Review a refund.',
    )
}
type Effect = { org: string; run: (tx: Tx) => Promise<void> }
async function plan(event: Stripe.Event): Promise<Effect | undefined> {
  switch (event.type) {
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted': {
      const s = event.data.object,
        customer = reference(s.customer)
      const org = await locate(s.metadata.organization, (tx) =>
        tx.rows('select id from organizations where stripe_customer_id=$1', [customer]),
      )
      if (!org) return
      const licensed = s.items.data.find((i) => i.price.recurring?.usage_type === 'licensed')
      const seats = Number(s.metadata.seats) || licensed?.quantity || null
      const status = event.type.endsWith('deleted') ? 'canceled' : s.status
      return {
        org,
        run: async (tx) => {
          // Events can arrive in any order. Only a newer one may change what the tenant is entitled to.
          await tx.rows(
            `update organizations set billing_status=$1,seat_limit=$2,billing_updated_at=to_timestamp($3)
             where billing_updated_at is null or billing_updated_at<=to_timestamp($3)`,
            [status, seats, event.created],
          )
          await audit(tx, {
            actor: 'stripe',
            action: 'subscription',
            target: s.id,
            after: { status, seats },
          })
        },
      }
    }
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded':
    case 'checkout.session.expired': {
      const s = event.data.object,
        reservation = s.metadata?.reservation
      if (!reservation || !s.currency || !s.amount_total) return
      const org = await locate(s.metadata?.organization, (tx) =>
        tx.rows('select id from reservations where id::text=$1', [reservation]),
      )
      if (!org) return
      const currency = s.currency.toUpperCase(),
        amount = toMajor(s.amount_total, s.currency)
      return {
        org,
        run: async (tx) => {
          await tx.one('select id from reservations where id=$1 for update', [reservation])
          if (event.type === 'checkout.session.expired') {
            await tx.rows(
              "update payments set status='expired',updated_at=now() where session_id=$1 and status='open'",
              [s.id],
            )
            return
          }
          // A completed session can still be waiting on a bank. The later event settles it.
          if (s.payment_status !== 'paid') return
          await tx.rows(
            `insert into payments(reservation_id,session_id,payment_intent,amount,currency,status) values($1,$2,$3,$4,$5,'paid')
             on conflict(organization_id,session_id) do update set status='paid',payment_intent=excluded.payment_intent,amount=excluded.amount,currency=excluded.currency,updated_at=now()
             where payments.status in ('open','expired')`,
            [reservation, s.id, reference(s.payment_intent), amount, currency],
          )
          await settlePayments(tx, reservation)
          await audit(tx, {
            actor: 'stripe',
            action: 'payment_received',
            target: reservation,
            after: { amount, currency },
          })
        },
      }
    }
    case 'charge.refunded':
    case 'charge.dispute.created': {
      const item = event.data.object
      const intent = reference(item.payment_intent)
      if (!intent) return
      const org = await locate(item.metadata.organization, (tx) =>
        tx.rows('select id from payments where payment_intent=$1', [intent]),
      )
      // A refund can overtake its payment. Refusing it makes Stripe deliver it again later.
      if (!org) {
        if (item.metadata.organization && (await serves(item.metadata.organization)))
          throw deny('Payment not recorded yet', 409)
        return
      }
      return {
        org,
        run: async (tx) => {
          const disputed = event.type === 'charge.dispute.created'
          const { reservation } = await tx.one<{ reservation: string }>(
            disputed
              ? "update payments set status='disputed',updated_at=now() where payment_intent=$1 returning reservation_id reservation"
              : 'update payments set refunded=greatest(refunded,$2),updated_at=now() where payment_intent=$1 returning reservation_id reservation',
            disputed
              ? [intent]
              : [intent, toMajor((item as Stripe.Charge).amount_refunded, item.currency)],
          )
          await settlePayments(tx, reservation)
          if (disputed)
            await alert(
              tx,
              'high',
              'payment_disputed',
              reservation,
              'A guest disputed a card payment. Respond in Stripe before its deadline.',
            )
          await audit(tx, {
            actor: 'stripe',
            action: disputed ? 'payment_disputed' : 'payment_refunded',
            target: reservation,
          })
        },
      }
    }
  }
}
export async function stripeEvent(raw: string, signature: string) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET
  if (!secret) throw deny('Not found', 404)
  let event: Stripe.Event
  try {
    event = Stripe.webhooks.constructEvent(raw, signature, secret)
  } catch {
    throw deny('Invalid signature')
  }
  const effect = await plan(event)
  if (!effect) return { received: true }
  const applied = await tenant(effect.org, async (tx) => {
    // Recorded with its effect, so a crash between the two is impossible. Card and guest details are not kept.
    const fresh = await tx.rows(
      `insert into webhook_inbox(provider_code,event_type,external_event_id,headers,payload,status,processed_at)
       values('stripe',$1,$2,'{}','{}','processed',now()) on conflict do nothing returning id`,
      [event.type, event.id],
    )
    if (fresh.length) await effect.run(tx)
    return fresh.length === 1
  })
  return { received: true, applied }
}
