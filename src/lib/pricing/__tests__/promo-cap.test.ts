// PROMO_OFFER_CAP counts promotional offer creates already planned in the same
// plan (per product), not only the offers that exist now.
import { describe, it, expect } from 'vitest';
import { planOfferChanges } from '..';

const product = { platform: 'apple', type: 'subscription', id: '9200000001' } as const;
const other = { platform: 'apple', type: 'subscription', id: '9200000002' } as const;
const app = { bundleId: 'com.example.app' };
const base = (p: typeof product | typeof other) => ({
  product: p,
  capturedAt: '2030-01-01T00:00:00Z',
  territories: { US: { territory: 'US', currency: 'USD', current: { currency: 'USD', amount: '59.99', pricePointId: 'us-5999' } } },
});
const ladders = { US: { currency: 'USD', points: [{ id: 'us-2999', customerPrice: '29.99' }, { id: 'us-5999', customerPrice: '59.99' }] } };
const existingPromos = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ kind: 'apple.promo', storeId: `s${i}`, key: `old${i}`, mode: 'PAY_UP_FRONT', duration: 'P1Y', periods: 1, prices: {} }));

function input(id: string, p: typeof product | typeof other, existing: unknown[]) {
  return {
    spec: {
      id,
      productRef: p,
      kind: 'apple.promo',
      mode: 'PAY_UP_FRONT',
      duration: 'P1Y',
      pricing: { type: 'percentOfCurrent', percent: '50', basis: 'totalOverDuration', snap: 'nearest' },
      territories: 'all',
      syncWithBase: false,
    } as never,
    billingPeriod: 'P1Y' as const,
    base: base(p) as never,
    ladders: ladders as never,
    existing: existing as never,
  };
}

const plan = (inputs: ReturnType<typeof input>[]) => planOfferChanges({ app, createdAt: '2030-01-01T00:00:00Z', id: 'p', today: '2030-01-01', inputs });

describe('promotional offer cap across a plan', () => {
  it('refuses a second create when the first already reaches the cap', () => {
    const existing = existingPromos(9);
    const result = plan([input('A', product, existing), input('B', product, existing)]);
    expect(result.entries[0].action).toBe('create');
    expect(result.entries[1].action).toBe('refused');
    expect(result.entries[1].refusals.map((r) => r.code)).toEqual(['PROMO_OFFER_CAP']);
    expect(result.entries[1].refusals[0].message).toContain('this plan already creates 1');
    expect(result.changeSet.ops).toHaveLength(1);
  });

  it('allows creates up to the cap', () => {
    const existing = existingPromos(8);
    const result = plan([input('A', product, existing), input('B', product, existing), input('C', product, existing)]);
    expect(result.entries.map((e) => e.action)).toEqual(['create', 'create', 'refused']);
  });

  it('counts per product', () => {
    const result = plan([input('A', product, existingPromos(9)), input('B', other, existingPromos(9))]);
    expect(result.entries.map((e) => e.action)).toEqual(['create', 'create']);
  });

  it('does not count a create refused as a duplicate key', () => {
    const existing = existingPromos(8);
    const result = plan([input('A', product, existing), input('A', product, existing), input('B', product, existing)]);
    expect(result.entries.map((e) => e.action)).toEqual(['create', 'refused', 'create']);
    expect(result.entries[1].refusals.map((r) => r.code)).toEqual(['AMBIGUOUS_OFFER']);
  });
});
