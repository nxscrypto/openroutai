'use client';

import { useState } from 'react';
import { startCheckout } from './checkoutClient';

// Plain "go to Stripe Checkout" button. Used when the user has no card on
// file yet; otherwise PurchaseButton offers the saved cards first.
export default function BuyButton({ priceId, label }: { priceId: string; label: string }) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleClick = async () => {
    setLoading(true);
    setError(null);
    try {
      const err = await startCheckout(priceId);
      if (err) setError(err);
    } catch (e) {
      setError(`Network error: ${(e as Error).message || 'request failed'}`);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="flex flex-col items-end gap-1">
      <button
        onClick={handleClick}
        disabled={loading}
        className="text-[12.5px] font-semibold text-bg bg-accent rounded-full px-4 py-2 shadow-btn-primary hover:bg-accent-hover disabled:opacity-50 transition-colors"
      >
        {loading ? 'Loading…' : label}
      </button>
      {error && <span className="text-[11px] text-[#ff8585] max-w-[200px] text-right">{error}</span>}
    </div>
  );
}
