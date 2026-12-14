import { describe, it, expect } from 'vitest';
import { bulkPriceRangeLines, playPriceRangeWarnings, raiseToPlayMinimum } from '../play-price-range';

describe('Google Play price ranges in the web bulk flows', () => {
  it('a preview row: raised to the minimum or above the maximum warn; else nothing', () => {
    expect(playPriceRangeWarnings({ regionCode: 'US', price: { currencyCode: 'USD', units: '0', nanos: 40_000_000 } })).toEqual([
      "US: USD 0.04 is below Google Play's minimum of USD 0.05 there; raised to USD 0.05",
    ]);
    expect(playPriceRangeWarnings({ regionCode: 'US', price: { currencyCode: 'USD', units: '1000' } })[0]).toMatch(/^US: USD 1000 is above Google Play's listed maximum of USD 999\.99/);
    expect(playPriceRangeWarnings({ regionCode: 'AR', price: { currencyCode: 'USD', units: '1' } })).toEqual([]);
    expect(playPriceRangeWarnings({ regionCode: 'US', price: { currencyCode: 'USD', units: '4', nanos: 990_000_000 } })).toEqual([]);
    // A flagged row (no exchange rate) has no price to judge
    expect(playPriceRangeWarnings({ regionCode: 'US', price: { currencyCode: 'USD', units: '0' }, error: 'MISSING_EXCHANGE_RATE' })).toEqual([]);
  });

  it('raises prices below the minimum in what is sent, and keeps every region', () => {
    const { prices, raised } = raiseToPlayMinimum({
      US: { currencyCode: 'USD', units: '0', nanos: 40_000_000 },
      GB: { currencyCode: 'GBP', units: '1000' },
      JP: { currencyCode: 'JPY', units: '120' },
    });
    expect(prices).toEqual({
      US: { currencyCode: 'USD', units: '0', nanos: 50_000_000 },
      GB: { currencyCode: 'GBP', units: '1000' },
      JP: { currencyCode: 'JPY', units: '120' },
    });
    expect(raised.map((r) => r.regionCode)).toEqual(['US']);
  });

  it('/api/bulk preview lines: the warnings of items that will be written', () => {
    expect(
      bulkPriceRangeLines([
        {
          id: 'premium',
          basePlanId: 'monthly',
          success: true,
          warnings: [
            { regionCode: 'US', code: 'RAISED_TO_STORE_MINIMUM', message: 'US: raised' },
            // listed with the currency changes instead
            { regionCode: 'AR', code: 'CURRENCY_CONVERTED', message: 'AR: converted' },
          ],
        },
        { id: 'coins', success: false, warnings: [{ regionCode: 'GB', code: 'ABOVE_STORE_MAXIMUM', message: 'GB: too high' }] },
      ])
    ).toEqual(['premium · monthly · US: raised']);
  });
});
