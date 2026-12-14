import { describe, it, expect } from 'vitest';
import { bulkPriceRangeLines, dropBelowPlayMinimum, playPriceRangeWarnings } from '../play-price-range';

describe('Google Play price ranges in the web bulk flows', () => {
  it('a preview row: below the minimum says it is skipped; above the maximum and another currency warn; else nothing', () => {
    expect(playPriceRangeWarnings({ regionCode: 'US', price: { currencyCode: 'USD', units: '0', nanos: 40_000_000 } })).toEqual([
      "US: USD 0.04 is below Google Play's minimum of USD 0.05 there: this region is skipped",
    ]);
    expect(playPriceRangeWarnings({ regionCode: 'US', price: { currencyCode: 'USD', units: '1000' } })[0]).toMatch(/^US: USD 1000 is above Google Play's listed maximum of USD 999\.99/);
    expect(playPriceRangeWarnings({ regionCode: 'AR', price: { currencyCode: 'USD', units: '1' } })[0]).toMatch(/its range wasn't checked$/);
    expect(playPriceRangeWarnings({ regionCode: 'US', price: { currencyCode: 'USD', units: '4', nanos: 990_000_000 } })).toEqual([]);
    // A flagged row (no exchange rate) has no price to judge
    expect(playPriceRangeWarnings({ regionCode: 'US', price: { currencyCode: 'USD', units: '0' }, error: 'MISSING_EXCHANGE_RATE' })).toEqual([]);
  });

  it('leaves prices below the minimum out of what is sent', () => {
    const { kept, skipped } = dropBelowPlayMinimum({
      US: { currencyCode: 'USD', units: '0', nanos: 40_000_000 },
      GB: { currencyCode: 'GBP', units: '1000' },
      JP: { currencyCode: 'JPY', units: '120' },
    });
    expect(Object.keys(kept)).toEqual(['GB', 'JP']);
    expect(skipped).toEqual([{ regionCode: 'US', message: "US: USD 0.04 is below Google Play's minimum of USD 0.05 there" }]);
  });

  it('/api/bulk preview lines: below-minimum skips and the warnings of items that will be written', () => {
    expect(
      bulkPriceRangeLines([
        {
          id: 'premium',
          basePlanId: 'monthly',
          success: true,
          skippedRegions: [
            { regionCode: 'US', code: 'BELOW_STORE_MINIMUM', reason: 'US: too low' },
            { regionCode: 'JP', code: 'NO_PRICE', reason: 'no price' },
          ],
          warnings: [{ regionCode: 'GB', code: 'ABOVE_STORE_MAXIMUM', message: 'GB: too high' }],
        },
        { id: 'coins', success: false, warnings: [{ regionCode: 'GB', code: 'ABOVE_STORE_MAXIMUM', message: 'GB: too high' }] },
      ])
    ).toEqual(['premium · monthly · skipped: US: too low', 'premium · monthly · GB: too high']);
  });
});
