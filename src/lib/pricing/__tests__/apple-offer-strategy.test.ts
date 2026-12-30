// App Store offers priced by a strategy (PRI-257): targets from the strategy,
// snapped to each territory's ladder under the usual offer rules.
import { describe, it, expect } from 'vitest';
import { planOfferChanges } from '..';

const product = { platform: 'apple', type: 'subscription', id: '9200000001' } as const;
const app = { bundleId: 'com.example.app' };
const base = {
  product,
  capturedAt: '2030-01-01T00:00:00Z',
  territories: {
    GB: { territory: 'GB', currency: 'GBP', current: { currency: 'GBP', amount: '49.99', pricePointId: 'gb-4999' } },
    US: { territory: 'US', currency: 'USD', current: { currency: 'USD', amount: '59.99', pricePointId: 'us-5999' } },
    JP: { territory: 'JP', currency: 'JPY', current: { currency: 'JPY', amount: '1000', pricePointId: 'jp-1000' } },
  },
};
const ladders = {
  GB: { currency: 'GBP', points: [{ id: 'gb-2999', customerPrice: '29.99' }, { id: 'gb-3099', customerPrice: '30.99' }, { id: 'gb-4999', customerPrice: '49.99' }] },
  US: { currency: 'USD', points: [{ id: 'us-2999', customerPrice: '29.99' }, { id: 'us-3699', customerPrice: '36.99' }, { id: 'us-3799', customerPrice: '37.99' }, { id: 'us-5999', customerPrice: '59.99' }] },
  JP: { currency: 'JPY', points: [{ id: 'jp-900', customerPrice: '900' }, { id: 'jp-1000', customerPrice: '1000' }, { id: 'jp-5600', customerPrice: '5600' }] },
};

function plan(pricing: unknown, territories: unknown = 'all') {
  return planOfferChanges({
    app,
    createdAt: '2030-01-01T00:00:00Z',
    id: 'p',
    today: '2030-01-01',
    inputs: [
      {
        spec: { id: 'half', productRef: product, kind: 'apple.promo', mode: 'PAY_UP_FRONT', duration: 'P1Y', pricing, territories, syncWithBase: false } as never,
        billingPeriod: 'P1Y',
        base: base as never,
        ladders: ladders as never,
        existing: [],
        now: new Date('2030-01-01T00:00:00Z'),
      },
    ],
  });
}

const direct = { type: 'strategy', strategy: 'direct', base: { territory: 'GB', amount: '30' }, exchangeRates: { GBP: '0.8', JPY: '150' } };

describe('App Store offer plans with strategy pricing', () => {
  it('converts the base price and snaps each territory to its own ladder', () => {
    const result = plan(direct);
    const entry = result.entries[0];
    expect(entry.action).toBe('create');
    const prices = Object.fromEntries(entry.changes.map((c) => [c.territory, `${c.after.amount} ${c.after.currency} ${c.after.pricePointId}`]));
    // GB: 30 -> 29.99; US: 30 / 0.8 = 37.50 -> 37.99
    expect(prices.GB).toBe('29.99 GBP gb-2999');
    expect(prices.US).toBe('37.99 USD us-3799');
    expect(entry.strategy?.strategy).toBe('direct');
    expect(entry.strategy?.derivation.rows.find((r) => r.territory === 'US')?.exactTarget).toBe('37.5');
    expect(entry.strategy?.referenceData).toEqual(['exchangeRates']);
  });

  it('takes the highest price point below the current price when the target is not below it (never a skip)', () => {
    const entry = plan(direct).entries[0];
    // JP: 30 / 0.8 x 150 = 5625 -> 5600, not below 1000: 900 instead, with a warning
    expect(entry.changes.find((c) => c.territory === 'JP')?.after.amount).toBe('900');
    expect(entry.warnings.join('\n')).toMatch(/^JP: .*not below the current price.*used 900 JPY/m);
    expect(entry.strategy?.derivation.rows.find((r) => r.territory === 'JP')?.flags.map((f) => f.code)).toContain('NOT_BELOW_CURRENT');
  });

  it('snaps on the side the rule names', () => {
    const entry = plan({ ...direct, snap: 'floor' }, ['US']).entries[0];
    expect(entry.changes.map((c) => c.after.amount)).toEqual(['36.99']);
  });

  it('skips a territory no rate covers with the reason, and prices the rest', () => {
    const withOdd = { ...base, territories: { ...base.territories, XX: { territory: 'XX', currency: 'XXX', current: { currency: 'XXX', amount: '9', pricePointId: 'xx-9' } } } };
    const result = planOfferChanges({
      app,
      createdAt: '2030-01-01T00:00:00Z',
      id: 'p',
      today: '2030-01-01',
      inputs: [
        {
          spec: { id: 'half', productRef: product, kind: 'apple.promo', mode: 'PAY_UP_FRONT', duration: 'P1Y', pricing: direct, territories: ['US', 'XX'], syncWithBase: false } as never,
          billingPeriod: 'P1Y',
          base: withOdd as never,
          ladders: ladders as never,
          existing: [],
        },
      ],
    });
    expect(result.entries[0].changes.map((c) => c.territory)).toEqual(['US']);
    expect(result.changeSet.skipped).toEqual([expect.objectContaining({ territory: 'XX', reason: 'INVALID_TARGET' })]);
    expect(result.entries[0].strategy?.needsStoreRates).toEqual(['XX']);
  });
});
