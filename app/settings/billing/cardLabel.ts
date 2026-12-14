// Plain module (no 'use client') so both server and client components can use it.
const BRAND_LABEL: Record<string, string> = {
  visa: 'Visa', mastercard: 'Mastercard', amex: 'Amex', discover: 'Discover',
  diners: 'Diners Club', jcb: 'JCB', unionpay: 'UnionPay', link: 'Link',
};

export function cardLabel(c: { brand: string; last4: string }) {
  const brand = (c.brand || '').toLowerCase();
  return `${BRAND_LABEL[brand] ?? c.brand} •••• ${c.last4}`;
}
