// Shared client-side helper: start a Stripe Checkout session for a price and
// navigate to it. Used as the fallback when the user wants to pay with a card
// that is not on file yet.
export async function startCheckout(priceId: string): Promise<string | null> {
  const res = await fetch('/api/stripe/checkout', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ price_id: priceId }),
  });
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('application/json') ? await res.json().catch(() => ({})) : {};
  if (res.ok && data.url) {
    window.location.href = data.url;
    return null;
  }
  return data.error || data.detail || `Server returned HTTP ${res.status}`;
}
