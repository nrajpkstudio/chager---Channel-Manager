import Stripe from 'stripe'
import { z } from 'zod'
import Decimal from 'decimal.js'
import type { FastifyRequest } from 'fastify'
import { canChange } from '@guestfrom/shared'
import { audit } from '../../packages/audit'
import { assertNoTransaction } from '../../packages/db'
import { authorized, deny } from './auth'
import { say } from './operations'
import { toMinor } from './stripe'
type Due = { org: string; reservation: string; balance: string; currency: string; version: number }
export async function createCheckout(due: Due) {
  if (!process.env.STRIPE_SECRET_KEY || !process.env.APP_ORIGIN)
    throw deny('Configure Stripe and APP_ORIGIN first', 409)
  assertNoTransaction()
  const origin = z.url({ protocol: /^https$/ }).parse(process.env.APP_ORIGIN)
  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, { timeout: 10000, maxNetworkRetries: 1 })
  const metadata = { reservation: due.reservation, organization: due.org }
  const session = await stripe.checkout.sessions.create(
    {
      mode: 'payment',
      success_url: origin,
      cancel_url: origin,
      metadata,
      payment_intent_data: { metadata },
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: due.currency.toLowerCase(),
            unit_amount: toMinor(due.balance, due.currency),
            product_data: { name: 'Accommodation' },
          },
        },
      ],
    },
    { idempotencyKey: [due.org, due.reservation, due.balance, due.version].join('-') },
  )
  if (!session.url) throw deny('Checkout unavailable', 409)
  return { id: session.id, url: session.url }
}
/** Reads what is owed, asks Stripe with no transaction open, then records the link and queues the message. */
export async function requestPayment(req: FastifyRequest, id: string, checkout = createCheckout) {
  const due = await authorized(req, async (tx, _user, role) => {
    if (!canChange(role, 'payment')) throw deny('Insufficient access', 403)
    const b = await tx.one<{
      total: string
      paid: string
      currency: string
      updated: Date
      thread: boolean
    }>(
      `select total_amount total,amount_paid paid,currency,updated_at updated,exists(select from messages m where m.reservation_id=r.id) thread
       from reservations r where id=$1 and status in ('confirmed','overbooked')`,
      [id],
    )
    if (!b.thread) throw deny('This guest has no conversation to send a link to', 409)
    const balance = new Decimal(b.total).minus(b.paid)
    if (balance.lte(0)) throw deny('No payable balance', 409)
    return {
      org: tx.org,
      reservation: id,
      balance: balance.toFixed(2),
      currency: b.currency,
      version: b.updated.getTime(),
    }
  })
  const session = await checkout(due)
  return authorized(req, async (tx, user, _role, from) => {
    await tx.rows(
      'insert into payments(reservation_id,session_id,amount,currency) values($1,$2,$3,$4) on conflict do nothing',
      [id, session.id, due.balance, due.currency],
    )
    await say(tx, id, 'Secure payment link: ' + session.url)
    await audit(tx, {
      ...from,
      actor: user,
      action: 'payment',
      target: id,
      after: { requested: due.balance, currency: due.currency },
    })
    return { ok: true as const }
  })
}
