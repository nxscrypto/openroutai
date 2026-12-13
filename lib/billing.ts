import type Stripe from 'stripe';
import { query } from './db';

// Mirror a Stripe invoice into or_invoices. Same columns/semantics as the
// webhook handler, so a row written here and later touched by the webhook
// stays consistent (ON CONFLICT updates the mutable fields).
export async function upsertInvoiceRow(userId: string, inv: Stripe.Invoice): Promise<void> {
  const subscriptionId =
    typeof inv.subscription === 'string' ? inv.subscription : inv.subscription?.id ?? null;
  const periodStart = inv.period_start ? new Date(inv.period_start * 1000).toISOString() : null;
  const periodEnd = inv.period_end ? new Date(inv.period_end * 1000).toISOString() : null;
  const paidAt =
    inv.status === 'paid' && inv.status_transitions?.paid_at
      ? new Date(inv.status_transitions.paid_at * 1000).toISOString()
      : null;
  const desc = (inv.lines?.data?.[0]?.description as string | undefined) || null;
  const kind = subscriptionId ? 'subscription' : 'one_time';

  await query(
    `INSERT INTO or_invoices (
       user_id, stripe_invoice_id, stripe_subscription_id,
       amount_due_cents, amount_paid_cents, currency, status,
       description, hosted_invoice_url, invoice_pdf_url,
       period_start, period_end, paid_at, kind
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
     ON CONFLICT (stripe_invoice_id) DO UPDATE SET
       status = EXCLUDED.status,
       amount_due_cents = EXCLUDED.amount_due_cents,
       amount_paid_cents = EXCLUDED.amount_paid_cents,
       hosted_invoice_url = EXCLUDED.hosted_invoice_url,
       invoice_pdf_url = EXCLUDED.invoice_pdf_url,
       paid_at = EXCLUDED.paid_at,
       description = EXCLUDED.description,
       kind = COALESCE(or_invoices.kind, EXCLUDED.kind)`,
    [
      userId,
      inv.id,
      subscriptionId,
      inv.amount_due,
      inv.amount_paid,
      inv.currency,
      inv.status,
      desc,
      inv.hosted_invoice_url || null,
      inv.invoice_pdf || null,
      periodStart,
      periodEnd,
      paidAt,
      kind,
    ]
  );
}

export async function upsertSubscriptionRow(userId: string, sub: Stripe.Subscription): Promise<void> {
  const priceId = sub.items.data[0]?.price.id || null;
  await query(
    `INSERT INTO or_subscriptions
       (user_id, stripe_subscription_id, stripe_price_id, status,
        current_period_start, current_period_end, cancel_at_period_end, canceled_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (stripe_subscription_id) DO UPDATE SET
       stripe_price_id = EXCLUDED.stripe_price_id,
       status = EXCLUDED.status,
       current_period_start = EXCLUDED.current_period_start,
       current_period_end = EXCLUDED.current_period_end,
       cancel_at_period_end = EXCLUDED.cancel_at_period_end,
       canceled_at = EXCLUDED.canceled_at,
       updated_at = now()`,
    [
      userId,
      sub.id,
      priceId,
      sub.status,
      new Date(sub.current_period_start * 1000).toISOString(),
      new Date(sub.current_period_end * 1000).toISOString(),
      sub.cancel_at_period_end,
      sub.canceled_at ? new Date(sub.canceled_at * 1000).toISOString() : null,
    ]
  );
}
