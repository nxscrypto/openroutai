import type Stripe from 'stripe';
import { getStripe } from './stripe';

// Products/prices that must always exist in Stripe. The billing page lists
// whatever is active in Stripe, so the easiest way to add a new option is to
// make sure Stripe has it. ensureCatalog() is idempotent: it looks each price
// up by lookup_key and only creates what is missing. It runs at most once per
// server process (cached promise), so it adds no latency after the first load.
const REQUIRED_PRICES: Array<{
  lookupKey: string;
  productName: string;      // exact Stripe product name to attach the price to
  productDescription: string; // used only if the product has to be created
  nickname: string;
  unitAmount: number;       // cents
  currency: string;
}> = [
  {
    lookupKey: 'ai_usage_tokens_399',
    productName: 'AI Usage Tokens',
    productDescription: 'AI LLM Usage Tokens',
    nickname: 'AI Usage Tokens — $399',
    unitAmount: 39900,
    currency: 'usd',
  },
  {
    lookupKey: 'ai_usage_tokens_799',
    productName: 'AI Usage Tokens',
    productDescription: 'AI LLM Usage Tokens',
    nickname: 'AI Usage Tokens — $799',
    unitAmount: 79900,
    currency: 'usd',
  },
];

let ensured: Promise<void> | null = null;

export function ensureCatalog(): Promise<void> {
  if (!ensured) {
    ensured = ensureCatalogOnce().catch((e) => {
      // Don't poison the cache on a transient failure; try again next request.
      ensured = null;
      console.error('[catalog] ensureCatalog failed:', (e as Error).message);
    });
  }
  return ensured;
}

async function findProductByName(stripe: Stripe, name: string): Promise<Stripe.Product | null> {
  const list = await stripe.products.list({ active: true, limit: 100 });
  return list.data.find((p) => p.name.trim().toLowerCase() === name.toLowerCase()) ?? null;
}

async function ensureCatalogOnce(): Promise<void> {
  const stripe = getStripe();
  const productCache = new Map<string, Stripe.Product>();

  for (const spec of REQUIRED_PRICES) {
    // 1. Already there by lookup_key? Done.
    const byKey = await stripe.prices.list({ lookup_keys: [spec.lookupKey], limit: 1 });
    if (byKey.data.length > 0) continue;

    // 2. Find (or create) the product.
    let product = productCache.get(spec.productName) ?? (await findProductByName(stripe, spec.productName));
    if (!product) {
      product = await stripe.products.create({
        name: spec.productName,
        description: spec.productDescription,
      });
      console.log(`[catalog] created product ${product.id} (${spec.productName})`);
    }
    productCache.set(spec.productName, product);

    // 3. An equivalent one-time price may already exist without a lookup_key
    //    (created by hand in the dashboard). Tag it instead of duplicating.
    const existing = await stripe.prices.list({ product: product.id, active: true, limit: 100 });
    const match = existing.data.find(
      (p) => !p.recurring && p.unit_amount === spec.unitAmount && p.currency === spec.currency
    );
    if (match) {
      await stripe.prices.update(match.id, { lookup_key: spec.lookupKey, nickname: spec.nickname });
      continue;
    }

    // 4. Create it.
    const price = await stripe.prices.create({
      product: product.id,
      unit_amount: spec.unitAmount,
      currency: spec.currency,
      lookup_key: spec.lookupKey,
      nickname: spec.nickname,
    });
    console.log(`[catalog] created price ${price.id} (${spec.nickname})`);
  }
}
