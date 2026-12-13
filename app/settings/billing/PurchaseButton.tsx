'use client';

import { useEffect, useState } from 'react';
import { loadStripe, type Stripe } from '@stripe/stripe-js';
import { startCheckout } from './checkoutClient';

export interface SavedCard {
  id: string;        // pm_...
  brand: string;
  last4: string;
  expMonth: number | null;
  expYear: number | null;
  isDefault: boolean;
}

let stripePromise: Promise<Stripe | null> | null = null;
function getStripeJs(pk: string) {
  if (!stripePromise) stripePromise = loadStripe(pk);
  return stripePromise;
}

const BRAND_LABEL: Record<string, string> = {
  visa: 'Visa', mastercard: 'Mastercard', amex: 'Amex', discover: 'Discover',
  diners: 'Diners Club', jcb: 'JCB', unionpay: 'UnionPay', link: 'Link',
};
export function cardLabel(c: { brand: string; last4: string }) {
  return `${BRAND_LABEL[c.brand.toLowerCase()] ?? c.brand} •••• ${c.last4}`;
}

/**
 * "Buy" / "Subscribe" button that lets the user pick one of the cards already
 * on file (default preselected) and charges it directly. "Use a different
 * card" falls back to Stripe Checkout, which also lists the saved cards.
 */
export default function PurchaseButton({
  priceId,
  label,
  productName,
  priceLabel,
  recurring,
  cards,
  publishableKey,
}: {
  priceId: string;
  label: string;
  productName: string;
  priceLabel: string;
  recurring: boolean;
  cards: SavedCard[];
  publishableKey: string | null;
}) {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string>(() => (cards.find(c => c.isDefault) ?? cards[0])?.id ?? '');
  const [busy, setBusy] = useState<'pay' | 'checkout' | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !busy) setOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, busy]);

  const goCheckout = async () => {
    setBusy('checkout');
    setError(null);
    try {
      const err = await startCheckout(priceId);
      if (err) setError(err);
    } catch (e) {
      setError((e as Error).message || 'Could not start checkout');
    } finally {
      setBusy(null);
    }
  };

  const finish = (kind: 'paid' | 'subscribed') => {
    const url = new URL(window.location.href);
    url.search = '';
    url.searchParams.set(kind, '1');
    window.location.href = url.toString();
  };

  const payWithSavedCard = async () => {
    if (!selected) return;
    setBusy('pay');
    setError(null);
    try {
      const res = await fetch('/api/stripe/pay-with-card', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ price_id: priceId, payment_method_id: selected }),
      });
      const data = await res.json().catch(() => ({}));

      if (res.ok && data.ok) {
        finish(recurring ? 'subscribed' : 'paid');
        return;
      }

      if (data.requires_action && data.client_secret) {
        // Card needs 3-D Secure. Run the challenge in the browser, then sync.
        if (!publishableKey) {
          setError('Your bank requires extra verification. Please use "Pay a different way".');
          return;
        }
        const stripe = await getStripeJs(publishableKey);
        if (!stripe) { setError('Could not load Stripe'); return; }
        const { error: confirmErr, paymentIntent } = await stripe.confirmCardPayment(data.client_secret);
        if (confirmErr) {
          setError(confirmErr.message || 'Authentication failed');
          return;
        }
        if (paymentIntent?.status === 'succeeded' || paymentIntent?.status === 'processing') {
          await fetch('/api/stripe/pay-with-card', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              sync: { invoice_id: data.invoice_id, subscription_id: data.subscription_id },
            }),
          }).catch(() => {});
          finish(recurring ? 'subscribed' : 'paid');
          return;
        }
        setError(`Payment ${paymentIntent?.status ?? 'did not complete'}. Try another card.`);
        return;
      }

      setError(data.error || data.detail || `Payment failed (HTTP ${res.status})`);
    } catch (e) {
      setError(`Network error: ${(e as Error).message || 'request failed'}`);
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <button
        onClick={() => { setError(null); setOpen(true); }}
        className="text-[12.5px] font-semibold text-bg bg-accent rounded-full px-4 py-2 shadow-btn-primary hover:bg-accent-hover disabled:opacity-50 transition-colors whitespace-nowrap"
      >
        {label}
      </button>

      {open && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`${label} ${productName}`}
          className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center p-0 sm:p-5 backdrop-blur-md"
          style={{ background: 'rgba(4,5,6,.78)' }}
          onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) setOpen(false); }}
        >
          <div className="w-full sm:max-w-[440px] bg-surface hairline-strong rounded-t-[18px] sm:rounded-[18px] px-5 sm:px-7 pt-6 pb-[max(24px,env(safe-area-inset-bottom))] shadow-modal animate-rise">
            <div className="flex items-start justify-between gap-4 mb-5">
              <div>
                <div className="text-[11px] uppercase tracking-[0.16em] text-text-4 mb-1">
                  {recurring ? 'Subscribe to' : 'Purchase'}
                </div>
                <div className="text-[17px] font-semibold leading-tight">{productName}</div>
                <div className="text-[14px] font-mono text-text-2 mt-1">{priceLabel}</div>
              </div>
              <button
                onClick={() => !busy && setOpen(false)}
                aria-label="Close"
                className="bg-transparent border-0 text-text-5 hover:text-text text-xl leading-none cursor-pointer -mr-1 -mt-1 px-1"
              >
                ×
              </button>
            </div>

            <div className="text-[11px] uppercase tracking-[0.16em] text-text-4 mb-2">Pay with a card on file</div>
            <div className="space-y-2">
              {cards.map((c) => {
                const checked = selected === c.id;
                return (
                  <label
                    key={c.id}
                    className={`flex items-center gap-3 rounded-[10px] px-3.5 py-3 cursor-pointer border transition-colors ${
                      checked ? 'border-accent/60 bg-accent/[0.06]' : 'border-border bg-card-alt hover:border-white/20'
                    }`}
                  >
                    <input
                      type="radio"
                      name={`card-${priceId}`}
                      value={c.id}
                      checked={checked}
                      onChange={() => setSelected(c.id)}
                      className="accent-[#d6f43a] w-4 h-4 flex-none"
                    />
                    <span className="text-[18px] leading-none flex-none" aria-hidden="true">💳</span>
                    <span className="flex-1 min-w-0">
                      <span className="block text-[14px] truncate">{cardLabel(c)}</span>
                      {c.expMonth && c.expYear && (
                        <span className="block text-[11.5px] text-text-4">
                          Exp {String(c.expMonth).padStart(2, '0')}/{c.expYear}
                        </span>
                      )}
                    </span>
                    {c.isDefault && (
                      <span className="text-[10px] uppercase tracking-[0.16em] text-accent flex-none">Default</span>
                    )}
                  </label>
                );
              })}
            </div>

            {error && (
              <div className="mt-4 bg-[#3a1a1a] text-[#ff8585] rounded-[10px] px-4 py-3 text-[13px]">{error}</div>
            )}

            <button
              onClick={payWithSavedCard}
              disabled={!!busy || !selected}
              className="mt-5 w-full text-[14px] font-semibold text-bg bg-accent hover:bg-accent-hover disabled:opacity-50 disabled:cursor-not-allowed rounded-full px-5 py-3 shadow-btn-primary transition-colors"
            >
              {busy === 'pay'
                ? 'Processing…'
                : `${recurring ? 'Subscribe' : 'Pay'} ${priceLabel.split(' / ')[0]}`}
            </button>
            <button
              onClick={goCheckout}
              disabled={!!busy}
              className="mt-2 w-full text-[13px] text-text-3 hover:text-text border border-border rounded-full px-5 py-2.5 disabled:opacity-50 transition-colors"
            >
              {busy === 'checkout' ? 'Opening checkout…' : 'Pay a different way'}
            </button>
            <p className="mt-3 text-[11px] text-text-5 text-center leading-relaxed">
              {recurring
                ? 'Billed monthly to the selected card until cancelled.'
                : 'Charged once to the selected card. A receipt is emailed to you.'}
            </p>
          </div>
        </div>
      )}
    </>
  );
}
