import Stripe from 'stripe'
import { z } from 'zod'
import Decimal from 'decimal.js'
import type { Tx } from '../../packages/db'
import { deny } from './auth'
export async function paymentLink(tx: Tx, id: string) {
  if (!process.env.STRIPE_SECRET_KEY || !process.env.APP_ORIGIN)
    throw deny('Configure Stripe and APP_ORIGIN first', 409)
  const origin = z.url({ protocol: /^https$/ }).parse(process.env.APP_ORIGIN)
  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY)
  const booking = await tx.one<{ amount: string; currency: string; updated_at: Date }>(
    "select total_amount amount,currency,updated_at from reservations where id=$1 and status='confirmed' for update",
    [id],
  )
  const currency = booking.currency.toLowerCase()
  const digits =
    new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions()
      .maximumFractionDigits ?? 2
  const unit_amount = new Decimal(booking.amount).mul(Decimal.pow(10, digits)).round().toNumber()
  if (unit_amount <= 0) throw deny('No payable balance', 409)
  const checkout = await stripe.checkout.sessions.create(
    {
      mode: 'payment',
      success_url: origin,
      cancel_url: origin,
      metadata: { reservation: id, organization: tx.org },
      line_items: [
        { quantity: 1, price_data: { currency, unit_amount, product_data: { name: 'Accommodation' } } },
      ],
    },
    { idempotencyKey: tx.org + '-' + id + '-' + booking.updated_at.getTime() },
  )
  if (!checkout.url) throw deny('Checkout unavailable', 409)
  return 'Secure payment link: ' + checkout.url
}
