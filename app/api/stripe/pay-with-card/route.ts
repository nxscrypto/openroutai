import { NextRequest, NextResponse } from 'next/server';
import type Stripe from 'stripe';
import { getSessionUser } from '@/lib/auth';
import { getStripe } from '@/lib/stripe';
import { upsertInvoiceRow, upsertSubscriptionRow } from '@/lib/billing';

// POST /api/stripe/pay-with-card
//
// Charges a card the user already has on file, without going through Stripe
// Checkout.
//
//   body: { price_id, payment_method_id }
//     recurring price  -> creates a subscription billed to that card
//     one-time price   -> creates + pays an invoice with that card
//
//   body: { sync: { invoice_id?, subscription_id? } }
//     called by the client after it completed a 3-D Secure challenge, so the
//     local tables reflect the paid state immediately instead of waiting for
//     the webhook.
//
// Responses:
//   { ok: true, status: 'paid' | 'active' | ... }
//   { ok: false, requires_action: true, client_secret, invoice_id?, subscription_id? }
//   { error: '...' }  (4xx/5xx)
export async function POST(req: NextRequest) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
  if (!user.stripe_customer_id) {
    return NextResponse.json({ error: 'No Stripe customer linked yet. Add a card first.' }, { status: 400 });
  }
  const customerId = user.stripe_customer_id;

  let body: {
    price_id?: string;
    payment_method_id?: string;
    sync?: { invoice_id?: string; subscription_id?: string };
  } = {};
  try { body = await req.json(); } catch { body = {}; }

  const stripe = getStripe();

  // ---- Post-3DS sync ------------------------------------------------------
  if (body.sync) {
    try {
      if (body.sync.subscription_id) {
        const sub = await stripe.subscriptions.retrieve(body.sync.subscription_id, {
          expand: ['latest_invoice'],
        });
        if ((typeof sub.customer === 'string' ? sub.customer : sub.customer.id) !== customerId) {
          return NextResponse.json({ error: 'Subscription does not belong to this customer' }, { status: 403 });
        }
        await upsertSubscriptionRow(user.id, sub);
        if (sub.latest_invoice && typeof sub.latest_invoice !== 'string') {
          await upsertInvoiceRow(user.id, sub.latest_invoice);
        }
        return NextResponse.json({ ok: true, status: sub.status });
      }
      if (body.sync.invoice_id) {
        const inv = await stripe.invoices.retrieve(body.sync.invoice_id);
        if ((typeof inv.customer === 'string' ? inv.customer : inv.customer?.id) !== customerId) {
          return NextResponse.json({ error: 'Invoice does not belong to this customer' }, { status: 403 });
        }
        await upsertInvoiceRow(user.id, inv);
        return NextResponse.json({ ok: true, status: inv.status });
      }
      return NextResponse.json({ error: 'sync needs invoice_id or subscription_id' }, { status: 400 });
    } catch (e) {
      return NextResponse.json({ error: (e as Error).message }, { status: 500 });
    }
  }

  // ---- New charge ---------------------------------------------------------
  const priceId = body.price_id;
  const pmId = body.payment_method_id;
  if (!priceId || !pmId) {
    return NextResponse.json({ error: 'price_id and payment_method_id are required' }, { status: 400 });
  }

  try {
    // The card must belong to this customer.
    const pm = await stripe.paymentMethods.retrieve(pmId);
    const pmCustomer = typeof pm.customer === 'string' ? pm.customer : pm.customer?.id;
    if (pmCustomer !== customerId) {
      return NextResponse.json({ error: 'That card is not on file for your account' }, { status: 403 });
    }

    const price = await stripe.prices.retrieve(priceId);
    if (!price.active) {
      return NextResponse.json({ error: 'This price is no longer available' }, { status: 400 });
    }
    const metadata = { or_user_id: user.id, price_id: price.id, source: 'saved_card' };

    if (price.recurring) {
      // ---- Subscription -------------------------------------------------
      const sub = await stripe.subscriptions.create({
        customer: customerId,
        items: [{ price: price.id, quantity: 1 }],
        default_payment_method: pmId,
        // Try to charge right away; if the card needs 3DS the subscription
        // is left `incomplete` and we hand the client_secret to the browser.
        payment_behavior: 'allow_incomplete',
        payment_settings: { payment_method_types: ['card'] },
        expand: ['latest_invoice.payment_intent'],
        metadata,
      });

      const invoice = sub.latest_invoice as Stripe.Invoice | null;
      const pi = invoice?.payment_intent as Stripe.PaymentIntent | null | undefined;

      if (sub.status === 'active' || sub.status === 'trialing') {
        await upsertSubscriptionRow(user.id, sub);
        if (invoice) await upsertInvoiceRow(user.id, invoice);
        return NextResponse.json({ ok: true, status: sub.status, subscription_id: sub.id });
      }

      if (pi && (pi.status === 'requires_action' || pi.status === 'requires_confirmation') && pi.client_secret) {
        await upsertSubscriptionRow(user.id, sub);
        return NextResponse.json({
          ok: false,
          requires_action: true,
          client_secret: pi.client_secret,
          subscription_id: sub.id,
          invoice_id: invoice?.id,
        });
      }

      // Payment failed outright (declined, etc.). Don't leave a dangling
      // incomplete subscription around.
      const declineMsg =
        pi?.last_payment_error?.message || 'Your card was declined. Try another card.';
      await stripe.subscriptions.cancel(sub.id).catch(() => {});
      return NextResponse.json({ error: declineMsg }, { status: 402 });
    }

    // ---- One-time purchase ---------------------------------------------
    if (price.unit_amount === null) {
      return NextResponse.json({ error: 'This price has no fixed amount' }, { status: 400 });
    }

    // Build a real Stripe invoice so the customer gets a hosted receipt + PDF,
    // the same as a purchase made through Checkout with invoice_creation.
    const draft = await stripe.invoices.create({
      customer: customerId,
      collection_method: 'charge_automatically',
      auto_advance: false,
      default_payment_method: pmId,
      payment_settings: { payment_method_types: ['card'] },
      metadata,
    });
    await stripe.invoiceItems.create({
      customer: customerId,
      invoice: draft.id,
      price: price.id,
      quantity: 1,
      metadata,
    });
    await stripe.invoices.finalizeInvoice(draft.id);

    let paid: Stripe.Invoice;
    try {
      paid = await stripe.invoices.pay(draft.id, {
        payment_method: pmId,
        off_session: false, // the customer is present, so 3DS can be completed
      });
    } catch (e) {
      const err = e as Stripe.errors.StripeError & { payment_intent?: Stripe.PaymentIntent };
      // Card needs authentication: hand the PaymentIntent to the browser.
      if (err.code === 'invoice_payment_intent_requires_action' || err.payment_intent?.status === 'requires_action') {
        const inv = await stripe.invoices.retrieve(draft.id, { expand: ['payment_intent'] });
        const pi = inv.payment_intent as Stripe.PaymentIntent | null;
        if (pi?.client_secret) {
          await upsertInvoiceRow(user.id, inv);
          return NextResponse.json({
            ok: false,
            requires_action: true,
            client_secret: pi.client_secret,
            invoice_id: inv.id,
          });
        }
      }
      // Declined or otherwise failed: void the invoice so it doesn't linger as "open".
      await stripe.invoices.voidInvoice(draft.id).catch(() => {});
      const msg = err.message || 'Payment failed. Try another card.';
      return NextResponse.json({ error: msg }, { status: 402 });
    }

    await upsertInvoiceRow(user.id, paid);
    return NextResponse.json({ ok: true, status: paid.status, invoice_id: paid.id });
  } catch (e) {
    console.error('[pay-with-card] error:', (e as Error).message);
    return NextResponse.json({ error: (e as Error).message || 'Server error' }, { status: 500 });
  }
}
