// The shared offer pricing picker (PRI-257) as plain data: the pricing rule
// each form sends, and the per-territory strategy facts in the review rows.
import { describe, it, expect } from 'vitest';
import type { OfferPlanEntry, OfferStrategyPreview } from '@/lib/pricing';
import {
  appleOfferReviewChanges,
  applePricingRequest,
  initialApplePricingForm,
  initialStrategyForm,
  parseFixedPrices,
  strategyDetail,
  strategyFillPricing,
  strategyRule,
} from '../offer-pricing';

describe('applePricingRequest', () => {
  it('sends percent of current as before, rounding only when one is chosen (old plans hash the same)', () => {
    const form = initialApplePricingForm('totalOverDuration');
    expect(applePricingRequest(form)).toEqual({ pricing: { type: 'percentOfCurrent', percent: '50', basis: 'totalOverDuration', snap: 'nearest' } });
    expect(applePricingRequest({ ...form, rounding: 'nearest-99' })).toEqual({ pricing: expect.objectContaining({ rounding: 'nearest-99' }) });
    expect(applePricingRequest({ ...form, percent: 'half' })).toEqual({ error: expect.stringMatching(/Percent/) });
  });

  it('sends fixed prices typed one territory per line', () => {
    const form = { ...initialApplePricingForm('perPeriod'), type: 'fixed' as const, fixed: 'us=19.99\nGB 15.990\n# note\nJP,2900\n', rounding: 'round-up' as const };
    expect(applePricingRequest(form)).toEqual({ pricing: { type: 'fixed', prices: { US: '19.99', GB: '15.99', JP: '2900' }, rounding: 'round-up' } });
    expect(parseFixedPrices('US=19.99\nUS=1')).toEqual({ error: expect.stringMatching(/line 2: US is listed twice/) });
    expect(parseFixedPrices('USA=19.99')).toEqual({ error: expect.stringMatching(/line 1/) });
    expect(parseFixedPrices('US=abc')).toEqual({ error: expect.stringMatching(/amount/) });
    expect(parseFixedPrices('')).toEqual({ error: expect.stringMatching(/at least one/) });
  });

  it('sends a strategy with its base, rounding always (no unseen store default) and the snap', () => {
    const form = { ...initialApplePricingForm('totalOverDuration'), type: 'strategy' as const, snap: 'floor' as const, strategy: { ...initialStrategyForm('apple'), baseAmount: '29.99' } };
    expect(applePricingRequest(form)).toEqual({ pricing: { type: 'strategy', strategy: 'ppp', base: { territory: 'US', amount: '29.99' }, rounding: 'none', snap: 'floor' } });
  });
});

describe('strategyRule', () => {
  const form = { ...initialStrategyForm('google'), baseAmount: '30' };

  it('defaults Google Play to .99 rounding, the App Store to snapping only', () => {
    expect(initialStrategyForm('google').rounding).toBe('nearest-99');
    expect(initialStrategyForm('apple').rounding).toBe('none');
  });

  it('needs a base territory and a positive price', () => {
    expect(strategyRule({ ...form, baseTerritory: 'USA' })).toEqual({ error: expect.stringMatching(/Base territory/) });
    expect(strategyRule({ ...form, baseAmount: '0' })).toEqual({ error: expect.stringMatching(/Base price/) });
    expect(strategyRule({ ...form, baseTerritory: 'gb' })).toEqual({ rule: expect.objectContaining({ base: { territory: 'GB', amount: '30' } }) });
  });

  it('reads the custom table, and refuses an empty or unreadable one', () => {
    expect(strategyRule({ ...form, strategy: 'custom', multipliers: 'GB=0.9\nIN=0.4' })).toEqual({ rule: expect.objectContaining({ strategy: 'custom', multipliers: { GB: '0.9', IN: '0.4' } }) });
    expect(strategyRule({ ...form, strategy: 'custom' })).toEqual({ error: expect.stringMatching(/type or paste the table/) });
    expect(strategyRule({ ...form, strategy: 'custom', multipliers: 'GB=99' })).toEqual({ error: expect.stringMatching(/^Custom multipliers:/) });
    // Another strategy never sends a table typed earlier
    expect(strategyRule({ ...form, strategy: 'bigmac', multipliers: 'GB=0.9' })).toEqual({ rule: expect.not.objectContaining({ multipliers: expect.anything() }) });
  });
});

const preview: OfferStrategyPreview = {
  strategy: 'custom',
  base: { territory: 'US', amount: '29.99' },
  filled: { IN: '0.3123', VE: '0.004' },
  pppPastLimit: [],
  needsStoreRates: [],
  referenceData: ['ppp'],
  territories: {
    GB: { multiplier: '0.9', source: 'custom', exchangeRate: '0.79', exchangeRateSource: 'spec' },
    IN: { multiplier: '0.3123', source: 'ppp-fill', exchangeRate: '83', exchangeRateSource: 'fallback' },
  },
};

describe('strategy facts for the preview and review', () => {
  it("says how a territory was priced: computed price, multiplier and source, a rate that wasn't the operator's, warnings", () => {
    expect(strategyDetail(preview, 'GB', { amount: '23.6829', currency: 'GBP' })).toBe('computed 23.6829 GBP · ×0.9 (your table)');
    expect(strategyDetail(preview, 'IN', undefined, ['suspect figure'])).toBe('×0.3123 (PPP fill) · rate from built-in fallback rates · suspect figure');
    expect(strategyDetail(undefined, 'GB')).toBeUndefined();
  });

  it('offers the PPP fills within the table range for copying into the table', () => {
    const fills = strategyFillPricing(preview);
    expect(fills.filled).toEqual({ IN: '0.3123', VE: '0.004' });
    expect(fills.copyable).toEqual({ IN: '0.3123' });
    expect(strategyFillPricing(undefined).filled).toEqual({});
  });

  it('marks PPP fills in the App Store review rows and adds the strategy facts', () => {
    const entry = {
      changes: [
        { territory: 'GB', before: null, after: { currency: 'GBP', amount: '22.99', pricePointId: 'gb' } },
        { territory: 'IN', before: null, after: { currency: 'INR', amount: '799', pricePointId: 'in' } },
      ],
      strategy: {
        ...preview,
        derivation: {
          rows: [
            { territory: 'GB', currency: 'GBP', exactTarget: '23.6829', flags: [], ok: true },
            { territory: 'IN', currency: 'INR', exactTarget: '777.3', flags: [{ code: 'NEAREST_PRICE_POINT', severity: 'warning', message: 'nearest point used' }], ok: true },
          ],
        },
      },
    } as unknown as OfferPlanEntry;
    const rows = appleOfferReviewChanges(entry, (t) => (t === 'GB' ? 'United Kingdom' : t));
    expect(rows[0]).toMatchObject({ id: 'GB', label: 'United Kingdom', after: '22.99 GBP', detail: 'computed 23.6829 GBP · ×0.9 (your table)' });
    expect(rows[0]).not.toHaveProperty('note');
    expect(rows[1]).toMatchObject({ note: 'PPP fill', detail: expect.stringContaining('nearest point used') });
  });

  it('leaves percent-of-current review rows as they were', () => {
    const entry = { changes: [{ territory: 'GB', before: { currency: 'GBP', amount: '10' }, after: { currency: 'GBP', amount: '5' } }] } as unknown as OfferPlanEntry;
    expect(appleOfferReviewChanges(entry)).toEqual([{ id: 'GB', label: 'GB', before: '10 GBP', after: '5 GBP', beforeAmount: 10, afterAmount: 5 }]);
  });
});
