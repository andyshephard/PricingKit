import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  blockingMismatches,
  describeResolvedMismatch,
  isReviewStale,
  RESOLVED_MISMATCH_MESSAGE,
  resolvedMismatches,
  selectedRegionPrices,
  selectedTierTargets,
  takeReviewSnapshot,
} from '../review-snapshot';

const money = (currencyCode: string, units: string, nanos = 0) => ({ currencyCode, units, nanos });

describe('review snapshot', () => {
  it('sends what the review showed even when the live preview changes afterwards', () => {
    const preview = [
      { regionCode: 'US', price: money('USD', '9', 990000000) },
      { regionCode: 'GB', price: money('GBP', '8', 990000000) },
    ];
    const snapshot = takeReviewSnapshot(selectedRegionPrices(preview, new Set(['US', 'GB'])));

    // A late exchange-rate fetch recalculates GB in place
    preview[1].price.units = '7';
    preview[1].price.nanos = 490000000;

    expect(snapshot.prices.GB).toEqual(money('GBP', '8', 990000000));
    expect(snapshot.regions).toEqual(['GB', 'US']);
    expect(isReviewStale(snapshot, selectedRegionPrices(preview, new Set(['US', 'GB'])))).toBe(true);
  });

  it('is stale when a region is added or dropped, or a frozen option changes; not when nothing changed', () => {
    const live = { US: money('USD', '9', 990000000), GB: money('GBP', '8', 990000000) };
    const snapshot = takeReviewSnapshot(live, { startDate: '2030-06-01' as string | null });
    expect(isReviewStale(snapshot, { GB: live.GB, US: live.US }, { startDate: '2030-06-01' })).toBe(false);
    expect(isReviewStale(snapshot, { ...live, DE: money('EUR', '9', 990000000) }, { startDate: '2030-06-01' })).toBe(true);
    expect(isReviewStale(snapshot, { US: live.US }, { startDate: '2030-06-01' })).toBe(true);
    expect(isReviewStale(snapshot, live, { startDate: null })).toBe(true);
    expect(isReviewStale(null, live)).toBe(false);
  });

  it('is frozen: the snapshot itself cannot be changed', () => {
    const snapshot = takeReviewSnapshot({ US: money('USD', '1') });
    expect(() => {
      (snapshot.prices as Record<string, unknown>).GB = money('GBP', '1');
    }).toThrow();
  });

  it('selected regions: never a flagged price; the App Store base territory always', () => {
    const preview = [
      { regionCode: 'US', price: money('USD', '10') },
      { regionCode: 'GB', price: money('GBP', '0'), error: 'MISSING_EXCHANGE_RATE' },
      { regionCode: 'DE', price: money('EUR', '9') },
      { regionCode: 'FR', price: money('EUR', '9') },
    ];
    expect(Object.keys(selectedRegionPrices(preview, new Set(['GB', 'DE'])))).toEqual(['DE']);
    expect(Object.keys(selectedRegionPrices(preview, new Set(['DE']), 'US')).sort()).toEqual(['DE', 'US']);
  });

  it('App Store tier targets: selected territories with a tier and no error only', () => {
    const preview = [
      { territoryCode: 'US', tierPrice: 9.99, currency: 'USD', tier: { id: 't1' } },
      { territoryCode: 'GB', tierPrice: 0, currency: 'GBP', error: 'MISSING_EXCHANGE_RATE' },
      { territoryCode: 'DE', tierPrice: 9.99, currency: 'EUR', noTierData: true },
      { territoryCode: 'FR', tierPrice: 8.99, currency: 'EUR', tier: { id: 't2' } },
    ];
    expect(selectedTierTargets(preview, new Set(['US', 'GB', 'DE']))).toEqual({ US: { targetPrice: 9.99, currency: 'USD' } });
  });
});

describe('bulk pricing dialogs apply the snapshot', () => {
  const files = [
    'products/bulk-pricing-modal.tsx',
    'subscriptions/bulk-pricing-modal.tsx',
    'subscriptions/apple-subscription-bulk-pricing-modal.tsx',
  ];
  it.each(files)('%s: executeApply sends only the review snapshot, and a stale review cannot apply', (file) => {
    const source = readFileSync(join(__dirname, '../..', file), 'utf8');
    const start = source.indexOf('const executeApply = async () => {');
    expect(start).toBeGreaterThan(0);
    const end = source.indexOf('\n  };\n', start);
    const body = source.slice(start, end);
    expect(body).toMatch(/updateSummary\.snapshot|const \{ snapshot \} = updateSummary/);
    expect(body).toMatch(/if \(!updateSummary \|\| reviewStale\)/);
    // Never rebuilt from the live preview or selection
    expect(body).not.toMatch(/previewPrices|selectedRegions|filterApplicablePrices/);
    expect(source).toContain('applyDisabled={reviewStale}');
  });
});

describe('resolvedMismatches: Apply writes only the reviewed App Store prices', () => {
  const reviewed = { US: { targetPrice: 9.99, currency: 'USD' }, JP: { targetPrice: 1500, currency: 'JPY' } };

  it('accepts points equal to the review at the currency scale, in the same currency', () => {
    expect(
      resolvedMismatches(reviewed, {
        US: { pricePointId: 'a', tierPrice: 9.99, customerPrice: '9.990', currency: 'USD' },
        JP: { pricePointId: 'b', tierPrice: 1500, customerPrice: '1500.0', currency: 'JPY' },
      })
    ).toEqual([]);
  });

  it("flags a stale ladder: the closest live point isn't the reviewed price", () => {
    const m = resolvedMismatches(reviewed, { US: { pricePointId: 'a', tierPrice: 10.49, customerPrice: '10.49', currency: 'USD' } });
    expect(m.map(describeResolvedMismatch)).toEqual(["US: reviewed USD 9.99, Apple's price point is USD 10.49"]);
  });

  it('flags a point in another currency, even with the same number', () => {
    const m = resolvedMismatches({ BG: { targetPrice: 9.99, currency: 'BGN' } }, { BG: { pricePointId: 'a', tierPrice: 9.99, customerPrice: '9.99', currency: 'EUR' } });
    expect(m.map(describeResolvedMismatch)).toEqual(["BG: reviewed BGN 9.99, Apple's price point is EUR 9.99"]);
  });

  it('flags a resolved territory the review never showed', () => {
    const m = resolvedMismatches(reviewed, { GB: { pricePointId: 'a', tierPrice: 7.99, customerPrice: '7.99', currency: 'GBP' } });
    expect(m.map(describeResolvedMismatch)).toEqual(['GB: not in the review']);
  });

  it('falls back to tierPrice and the reviewed currency for a response without them', () => {
    expect(resolvedMismatches(reviewed, { US: { pricePointId: 'a', tierPrice: 9.99 } })).toEqual([]);
    expect(resolvedMismatches(reviewed, { US: { pricePointId: 'a', tierPrice: 9.98 } })).toHaveLength(1);
  });

  // The reviewed target comes from the built-in tier table, so a fresh review
  // gives the same price and Apply refuses again: only deselecting helps
  it('tells the user to deselect the territories, not to review again', () => {
    expect(RESOLVED_MISMATCH_MESSAGE).toMatch(/deselect/i);
    expect(RESOLVED_MISMATCH_MESSAGE).not.toMatch(/review again/i);
  });
});

describe('blockingMismatches: only territories the server converted are written at another price than reviewed', () => {
  const reviewed = { US: { targetPrice: 9.99, currency: 'USD' }, BG: { targetPrice: 9.99, currency: 'BGN' } };
  // BG converted BGN -> EUR on the server and snapped to EUR 4.99
  const converted = { pricePointId: 'b', tierPrice: 4.99, customerPrice: '4.99', currency: 'EUR' };

  it("lets a CURRENCY_CONVERTED territory through", () => {
    expect(blockingMismatches(reviewed, { US: { pricePointId: 'a', tierPrice: 9.99, customerPrice: '9.99', currency: 'USD' }, BG: converted }, { BG: 'CURRENCY_CONVERTED' })).toEqual([]);
  });

  it('still blocks a mismatch in a territory without the code', () => {
    const m = blockingMismatches(reviewed, { US: { pricePointId: 'a', tierPrice: 10.49, customerPrice: '10.49', currency: 'USD' }, BG: converted }, { BG: 'CURRENCY_CONVERTED' });
    expect(m.map((x) => x.territory)).toEqual(['US']);
  });

  it('exempts nothing for a CURRENCY_CONVERTED code on a territory the review never priced', () => {
    const m = blockingMismatches({ US: reviewed.US }, { GB: { pricePointId: 'g', tierPrice: 7.99, customerPrice: '7.99', currency: 'GBP' } }, { GB: 'CURRENCY_CONVERTED' });
    expect(m.map((x) => x.territory)).toEqual(['GB']);
  });

  it('exempts nothing for another warning code', () => {
    expect(blockingMismatches(reviewed, { BG: converted }, { BG: 'CURRENCY_FROM_REVIEW' }).map((x) => x.territory)).toEqual(['BG']);
    expect(blockingMismatches(reviewed, { BG: converted }, undefined).map((x) => x.territory)).toEqual(['BG']);
  });
});

describe('App Store subscription dialog', () => {
  const source = readFileSync(join(__dirname, '../..', 'subscriptions/apple-subscription-bulk-pricing-modal.tsx'), 'utf8');

  it('executeApply sends no PATCH when a resolved price point differs from the review', () => {
    const start = source.indexOf('const executeApply = async () => {');
    const body = source.slice(start, source.indexOf('\n  };\n', start));
    const check = body.indexOf('blockingMismatches(snapshot.prices, resolved, warningCodes)');
    expect(check).toBeGreaterThan(body.indexOf('resolveMutation.mutateAsync'));
    expect(check).toBeLessThan(body.indexOf('updateMutation.mutateAsync'));
    const guard = body.indexOf('if (mismatches.length > 0) {', check);
    expect(guard).toBeGreaterThan(check);
    expect(body.slice(guard, body.indexOf('\n      }\n', guard))).toMatch(/\n\s*return;$/);
  });

  it("prices each territory in Apple's live currency, territories.ts only as a fallback", () => {
    const start = source.indexOf('const actualCurrencies = useMemo(');
    const body = source.slice(start, source.indexOf('}, [', start));
    expect(body).toContain('subscription.prices');
    expect(body).toContain('regionPriceCurrency(territory.alpha2, live, territory.currency)');
  });
});
