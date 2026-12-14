import { describe, it, expect } from 'vitest';
import { billingCurrencies, currencyChangeLines, describeStoredCurrencyChange, regionPriceCurrency, storedCurrencyChanges, unpricedCurrencyChanges } from '../region-currency';

const live = { US: 'USD', AR: 'USD', BG: 'EUR' };

describe('storedCurrencyChanges', () => {
  it("flags each region whose stored price isn't in the currency Play bills it in now", () => {
    const changes = storedCurrencyChanges(
      {
        US: { currencyCode: 'USD', units: '9', nanos: 990000000 },
        AR: { currencyCode: 'ARS', units: '9999' },
        BG: { currencyCode: 'BGN', units: '19', nanos: 990000000 },
        JP: { currencyCode: 'JPY', units: '1200' }, // not in the live data: not judged
      },
      live
    );
    expect(changes.map(describeStoredCurrencyChange)).toEqual(['AR: billing now in USD (was ARS 9999)', 'BG: billing now in EUR (was BGN 19.99)']);
  });

  it('flags nothing before the live data has loaded', () => {
    expect(storedCurrencyChanges({ AR: { currencyCode: 'ARS', units: '9999' } }, undefined)).toEqual([]);
  });
});

describe('regionPriceCurrency', () => {
  it("prices a new edit in Play's live currency, the built-in table only as a fallback", () => {
    expect(regionPriceCurrency('AR', live, 'ARS')).toBe('USD');
    expect(regionPriceCurrency('JP', live, 'JPY')).toBe('JPY');
    expect(regionPriceCurrency('AR', undefined, 'ARS')).toBe('ARS');
  });
});

describe('billingCurrencies', () => {
  it("prices a bulk strategy in Play's live currency, not the stored price's", () => {
    const stored = { AR: { currencyCode: 'ARS', units: '9999' }, JP: { currencyCode: 'JPY', units: '1200' } };
    expect(billingCurrencies(stored, live)).toEqual({ AR: 'USD', JP: 'JPY', US: 'USD', BG: 'EUR' });
    expect(billingCurrencies(stored, undefined)).toEqual({ AR: 'ARS', JP: 'JPY' });
  });
});

describe('unpricedCurrencyChanges', () => {
  const changes = storedCurrencyChanges({ AR: { currencyCode: 'ARS', units: '9999' }, BG: { currencyCode: 'BGN', units: '19' } }, live);

  it('lists the currency-changed regions an edit leaves out or prices in the old currency', () => {
    expect(
      unpricedCurrencyChanges(changes, { AR: { currencyCode: 'USD', units: '4', nanos: 990000000 }, BG: { currencyCode: 'BGN', units: '20' } }).map((c) => c.region)
    ).toEqual(['BG']);
    expect(unpricedCurrencyChanges(changes, {}).map((c) => c.region)).toEqual(['AR', 'BG']);
  });
});

describe('currencyChangeLines', () => {
  it('names each item, region, the new currency and the stored price', () => {
    expect(
      currencyChangeLines([
        { id: 'premium', basePlanId: 'monthly', currencyChanges: [{ regionCode: 'AR', billedIn: 'USD', storedPrice: 'ARS 9999', priced: false }] },
        { id: 'coins_100', currencyChanges: [{ regionCode: 'AR', billedIn: 'USD', storedPrice: 'ARS 500', priced: true }] },
        { id: 'other' },
      ])
    ).toEqual([
      'premium / monthly · AR: billing now in USD (was ARS 9999), not priced in the new currency: item left alone',
      'coins_100 · AR: billing now in USD (was ARS 500), priced in USD by this update',
    ]);
  });

  it('shows how a converted region was priced (both currencies and the rate)', () => {
    const message = 'AR: billing now in USD (was ARS 9999); converted ARS 9999 to USD 9.999 at 1 USD = 1000 ARS (Open Exchange Rates of 2026-12-14), then applied the percentage';
    expect(
      currencyChangeLines([
        {
          id: 'coins_100',
          currencyChanges: [{ regionCode: 'AR', billedIn: 'USD', storedPrice: 'ARS 9999', priced: true }],
          warnings: [
            { regionCode: 'AR', code: 'CURRENCY_CONVERTED', message },
            { regionCode: 'AR', code: 'RAISED_TO_STORE_MINIMUM', message: 'AR: raised' },
          ],
        },
      ])
    ).toEqual([`coins_100 · ${message}`]);
  });
});
