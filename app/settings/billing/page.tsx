import { redirect } from 'next/navigation';
import { getSessionUser } from '@/lib/auth';
import { query } from '@/lib/db';
import { stripeConfigured, getStripe, publishableKey } from '@/lib/stripe';
import { ensureCatalog } from '@/lib/catalog';
import AddCardForm from './AddCardForm';
import BuyButton from './BuyButton';
import PurchaseButton, { type SavedCard } from './PurchaseButton';
import { cardLabel } from './cardLabel';
import SetDefaultCardButton from './SetDefaultCardButton';

export const dynamic = 'force-dynamic';

interface Card {
  stripe_payment_method_id: string;
  brand: string;
  last4: string;
  exp_month: number | null;
  exp_year: number | null;
  is_default: boolean;
  created_at: string;
}

interface Sub {
  id: string;
  stripe_subscription_id: string | null;
  status: string;
  current_period_end: string | null;
  cancel_at_period_end: boolean;
  stripe_price_id: string | null;
}

interface Invoice {
  id: string;
  stripe_invoice_id: string;
  amount_due_cents: number;
  amount_paid_cents: number;
  currency: string;
  status: string;
  description: string | null;
  hosted_invoice_url: string | null;
  invoice_pdf_url: string | null;
  created_at: string;
  paid_at: string | null;
  period_start: string | null;
  period_end: string | null;
  kind: 'subscription' | 'one_time' | null;
}

interface Price {
  id: string;
  amount: number | null;
  currency: string;
  recurring: { interval: string } | null;
  nickname: string | null;
}
interface Product {
  id: string;
  name: string;
  description: string | null;
  prices: Price[];
}

const fmtPrice = (cents: number | null, currency: string, recurring?: { interval: string } | null) => {
  if (cents === null) return '';
  const amt = (cents / 100).toFixed(2);
  const cur = currency.toUpperCase();
  return `$${amt} ${cur}${recurring ? ` / ${recurring.interval}` : ''}`;
};

export default async function BillingPage({
  searchParams,
}: {
  searchParams?: Record<string, string | string[] | undefined>;
}) {
  let user;
  try {
    user = await getSessionUser();
  } catch (e) {
    console.error('[billing] getSessionUser failed:', (e as Error).message);
    return (
      <div className="bg-[#3a1a1a] text-[#ff8585] rounded-[12px] p-4">
        Auth error: {(e as Error).message}
      </div>
    );
  }
  if (!user) redirect('/login');

  const stripeReady = stripeConfigured();
  const pk = stripeReady ? publishableKey() : null;

  let cards: { rows: Card[] } = { rows: [] };
  let subs: { rows: Sub[] } = { rows: [] };
  let invoices: { rows: Invoice[] } = { rows: [] };

  try {
    cards = await query<Card>(
      `SELECT stripe_payment_method_id, brand, last4, exp_month, exp_year, is_default, created_at
       FROM or_payment_methods WHERE user_id = $1 ORDER BY is_default DESC, created_at DESC`,
      [user.id]
    );
  } catch (e) {
    console.error('[billing] cards query failed:', (e as Error).message);
  }

  // Exactly one card should be the default. Older webhook deliveries could
  // flag several, so reconcile against the Stripe customer's real default.
  if (stripeReady && user.stripe_customer_id && cards.rows.length > 0) {
    const defaults = cards.rows.filter((c) => c.is_default);
    if (defaults.length !== 1) {
      try {
        const customer = await getStripe().customers.retrieve(user.stripe_customer_id);
        const stripeDefault = !customer.deleted
          ? (typeof customer.invoice_settings?.default_payment_method === 'string'
              ? customer.invoice_settings.default_payment_method
              : customer.invoice_settings?.default_payment_method?.id) ?? null
          : null;
        const chosen =
          cards.rows.find((c) => c.stripe_payment_method_id === stripeDefault)?.stripe_payment_method_id ??
          (defaults[0] ?? cards.rows[0]).stripe_payment_method_id;
        await query(`UPDATE or_payment_methods SET is_default = (stripe_payment_method_id = $2) WHERE user_id = $1`, [user.id, chosen]);
        cards.rows = cards.rows
          .map((c) => ({ ...c, is_default: c.stripe_payment_method_id === chosen }))
          .sort((a, b) => Number(b.is_default) - Number(a.is_default));
      } catch (e) {
        console.error('[billing] default reconcile failed:', (e as Error).message);
      }
    }
  }

  try {
    subs = await query<Sub>(
      `SELECT id, stripe_subscription_id, status, current_period_end, cancel_at_period_end, stripe_price_id
       FROM or_subscriptions WHERE user_id = $1 ORDER BY created_at DESC`,
      [user.id]
    );
  } catch (e) {
    console.error('[billing] subs query failed:', (e as Error).message);
  }

  try {
    invoices = await query<Invoice>(
      `SELECT id, stripe_invoice_id, amount_due_cents, amount_paid_cents, currency, status,
              description, hosted_invoice_url, invoice_pdf_url, created_at, paid_at,
              period_start, period_end, kind
       FROM or_invoices WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50`,
      [user.id]
    );
  } catch (e) {
    console.error('[billing] invoices query failed:', (e as Error).message);
  }

  const products: Product[] = [];
  if (stripeReady) {
    try {
      // Make sure every option we sell (incl. the $799 token pack) exists in Stripe.
      await ensureCatalog();
      const stripe = getStripe();
      const prods = await stripe.products.list({ active: true, limit: 20 });
      for (const p of prods.data) {
        const prices = await stripe.prices.list({ product: p.id, active: true, limit: 10 });
        const list: Price[] = prices.data
          .filter((pr) => pr.unit_amount !== null)
          .map((pr) => ({
            id: pr.id,
            amount: pr.unit_amount,
            currency: pr.currency,
            recurring: pr.recurring ? { interval: pr.recurring.interval } : null,
            nickname: pr.nickname,
          }))
          .sort((a, b) => (a.amount ?? 0) - (b.amount ?? 0));
        if (list.length === 0) continue;
        products.push({ id: p.id, name: p.name, description: p.description, prices: list });
      }
    } catch (e) {
      console.error('[billing] products fetch failed:', (e as Error).message);
    }
  }

  const savedCards: SavedCard[] = cards.rows.map((c) => ({
    id: c.stripe_payment_method_id,
    brand: c.brand,
    last4: c.last4,
    expMonth: c.exp_month,
    expYear: c.exp_year,
    isDefault: c.is_default,
  }));

  const activeSubPriceIds = new Set(
    subs.rows.filter((s) => s.status === 'active' || s.status === 'trialing').map((s) => s.stripe_price_id)
  );

  const flag = (k: string) => {
    const v = searchParams?.[k];
    return v === '1' || (Array.isArray(v) && v[0] === '1');
  };
  const notice = flag('paid')
    ? { tone: 'ok', text: 'Payment received. Your receipt is listed under Invoices.' }
    : flag('subscribed')
    ? { tone: 'ok', text: 'Subscription active. Thanks!' }
    : flag('added')
    ? { tone: 'ok', text: 'Card saved. You can now use it to pay for any plan below.' }
    : flag('cancelled')
    ? { tone: 'warn', text: 'Checkout cancelled. Nothing was charged.' }
    : searchParams?.error
    ? { tone: 'warn', text: decodeURIComponent(String(searchParams.error)) }
    : null;

  return (
    <div className="max-w-[920px]">
      <h1 className="text-[22px] sm:text-[26px] font-semibold mb-1">Billing</h1>
      <p className="text-[13.5px] text-text-4 mb-6 sm:mb-8">Add a payment method, choose a plan, view invoices.</p>

      {notice && (
        <div
          className={`rounded-[12px] px-4 py-3 mb-6 text-[13px] ${
            notice.tone === 'ok' ? 'bg-[#1e3a23] text-[#9fe0ab]' : 'bg-[#3a2a17] text-[#ffd479]'
          }`}
        >
          {notice.text}
        </div>
      )}

      {/* Payment methods */}
      <div className="bg-surface hairline rounded-[14px] p-5 sm:p-7 mb-6">
        <div className="mb-4">
          <div className="text-[11px] uppercase tracking-[0.16em] text-text-4 mb-1">Payment methods</div>
          <div className="text-[14px] text-text-2">Cards on file for future charges</div>
        </div>

        {cards.rows.length === 0 ? (
          <div className="text-[13px] text-text-4 mb-4">No cards on file yet.</div>
        ) : (
          <div className="space-y-3 mb-5">
            {cards.rows.map((c) => (
              <div key={c.stripe_payment_method_id} className="flex items-center justify-between gap-3 bg-card-alt hairline rounded-[10px] px-4 py-3">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="text-[20px] flex-none">💳</div>
                  <div className="min-w-0">
                    <div className="text-[14px] truncate">{cardLabel(c)}</div>
                    {c.exp_month && c.exp_year && (
                      <div className="text-[11.5px] text-text-4">Exp {String(c.exp_month).padStart(2, '0')}/{c.exp_year}</div>
                    )}
                  </div>
                </div>
                <SetDefaultCardButton
                  paymentMethodId={c.stripe_payment_method_id}
                  isDefault={c.is_default}
                />
              </div>
            ))}
          </div>
        )}

        {stripeReady && (
          <div className="mt-4 pt-5 border-t border-border">
            <div className="text-[12px] uppercase tracking-[0.16em] text-text-4 mb-3">Add a new card</div>
            <AddCardForm />
          </div>
        )}
      </div>

      {/* Invoices */}
      {invoices.rows.length > 0 && (
        <div className="bg-surface hairline rounded-[14px] p-5 sm:p-7 mb-6">
          <div className="text-[11px] uppercase tracking-[0.16em] text-text-4 mb-3">Invoices</div>
          <div className="space-y-2">
            {invoices.rows.map((inv) => {
              const amt = ((inv.amount_paid_cents || inv.amount_due_cents) / 100).toFixed(2);
              const cur = inv.currency.toUpperCase();
              const created = new Date(inv.created_at);
              const isPaid = inv.status === 'paid';
              // Recurring if explicit kind set, OR description mentions subscription/monthly
              const isRecurring =
                inv.kind === 'subscription' ||
                /subscription|month|per month/i.test(inv.description || '');
              return (
                <div key={inv.id} className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 bg-card-alt hairline rounded-[10px] px-4 py-3">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className={`text-[10.5px] uppercase tracking-[0.14em] px-1.5 py-0.5 rounded ${isPaid ? 'bg-[#1e3a23] text-[#7fd490]' : 'bg-[#3a2a17] text-[#ffd479]'}`}>
                        {inv.status}
                      </span>
                      <span className="text-[10px] uppercase tracking-[0.14em] px-1.5 py-0.5 rounded bg-[#1e2a3a] text-[#7da3d4]">
                        {isRecurring ? 'Recurring' : 'One-time'}
                      </span>
                      <span className="text-[14px] font-mono">${amt} {cur}</span>
                      <span className="text-[11.5px] text-text-4">·</span>
                      <span className="text-[11.5px] text-text-4">{created.toLocaleDateString()}</span>
                    </div>
                    {inv.description && (
                      <div className="text-[11.5px] text-text-4 mt-1 line-clamp-1">{inv.description}</div>
                    )}
                  </div>
                  <div className="flex items-center gap-2 flex-none">
                    {inv.stripe_invoice_id.startsWith('ch_') ? (
                      // Backfilled charge — link to our own branded receipt page
                      <a href={`/receipts/${inv.id}`} target="_blank" rel="noopener noreferrer"
                        className="text-[12px] text-text-2 hover:text-text underline px-2 py-1">View</a>
                    ) : inv.hosted_invoice_url ? (
                      // Real Stripe invoice — link to Stripe hosted page
                      <a href={inv.hosted_invoice_url} target="_blank" rel="noopener noreferrer"
                        className="text-[12px] text-text-2 hover:text-text underline px-2 py-1">View</a>
                    ) : null}
                    {inv.invoice_pdf_url && (
                      <a href={inv.invoice_pdf_url} target="_blank" rel="noopener noreferrer"
                        className="text-[12px] font-semibold text-bg bg-accent hover:bg-accent-hover rounded-full px-3 py-1.5 transition-colors">PDF</a>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Available products */}
      {stripeReady && products.length > 0 && (
        <div className="bg-surface hairline rounded-[14px] p-5 sm:p-7 mb-6">
          <div className="text-[11px] uppercase tracking-[0.16em] text-text-4 mb-1">Plans &amp; services</div>
          {savedCards.length > 0 ? (
            <div className="text-[12.5px] text-text-4 mb-4">
              Pay with a card on file. Your default is {cardLabel(savedCards.find((c) => c.isDefault) ?? savedCards[0])}.
            </div>
          ) : (
            <div className="text-[12.5px] text-text-4 mb-4">
              Add a card above to pay in one tap, or check out with Stripe.
            </div>
          )}
          <div className="grid gap-3">
            {products.map((p) => (
              <div key={p.id} className="bg-card-alt hairline rounded-[12px] p-4 sm:p-5">
                <div className="flex flex-col sm:flex-row sm:items-baseline sm:justify-between gap-1 sm:gap-4 mb-2">
                  <div className="text-[16px] font-semibold">{p.name}</div>
                  {p.description && <div className="text-[12px] text-text-4 sm:text-right sm:max-w-[60%]">{p.description}</div>}
                </div>
                <div className="space-y-2 mt-3">
                  {p.prices.map((pr) => {
                    const priceLabel = fmtPrice(pr.amount, pr.currency, pr.recurring);
                    const alreadyActive = !!pr.recurring && activeSubPriceIds.has(pr.id);
                    return (
                      <div key={pr.id} className="flex items-center justify-between gap-3 bg-bg/40 rounded-[8px] px-3 py-2.5">
                        <div className="min-w-0">
                          <div className="text-[14px] font-mono">{priceLabel}</div>
                          {pr.nickname && p.prices.length > 1 && (
                            <div className="text-[11px] text-text-4 truncate">{pr.nickname}</div>
                          )}
                          {alreadyActive && (
                            <div className="text-[10.5px] uppercase tracking-[0.14em] text-accent mt-0.5">Active</div>
                          )}
                        </div>
                        {savedCards.length > 0 ? (
                          <PurchaseButton
                            priceId={pr.id}
                            label={pr.recurring ? (alreadyActive ? 'Renew' : 'Subscribe') : 'Buy'}
                            productName={p.name}
                            priceLabel={priceLabel}
                            recurring={!!pr.recurring}
                            cards={savedCards}
                            publishableKey={pk}
                          />
                        ) : (
                          <BuyButton priceId={pr.id} label={pr.recurring ? 'Subscribe' : 'Buy'} />
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Stripe customer portal */}
      {user.stripe_customer_id && stripeReady && (
        <div className="mt-6 text-center">
          <a
            href={`/api/stripe/portal?customer_id=${user.stripe_customer_id}`}
            className="text-[12.5px] text-text-4 hover:text-text underline"
          >
            Manage billing &amp; view invoices in the Stripe portal →
          </a>
        </div>
      )}
    </div>
  );
}
