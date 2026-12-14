import { describe, it, expect } from 'vitest';
import {
  calculateRegionalPrice,
  calculateBulkPrices,
  filterApplicablePrices,
} from '../strategies';
import { FALLBACK_EXCHANGE_RATES } from '../indexes/exchange-rates';
import { calculateNewPrice } from '@/lib/google-play/products';
import {
  TEST_PPP_DATA,
  TEST_EXCHANGE_RATES,
  APPLE_BILLED_IN_USD,
} from './fixtures/ppp-snapshot';
import type { Money } from '@/lib/google-play/types';
import { getNetflixMultiplier } from '../indexes/netflix';

describe('calculateRegionalPrice — direct strategy', () => {
  it('US base: applies exchange rate only (multiplier 1.0)', () => {
    const result = calculateRegionalPrice(
      49.99,
      'DE',
      'direct',
      'none',
      undefined,
      TEST_PPP_DATA,
      undefined,
      TEST_EXCHANGE_RATES
    );
    expect(result.multiplier).toBeCloseTo(1.0, 6);
    expect(result.multiplierSource).toBe('direct');
    expect(result.currencyCode).toBe('EUR');
    expect(result.rawPrice).toBeCloseTo(49.99 * 0.851, 2);
  });

  it('TR same-currency: 49.99 USD → 49.99 × TRY rate', () => {
    const result = calculateRegionalPrice(
      49.99,
      'TR',
      'direct',
      'none',
      undefined,
      TEST_PPP_DATA,
      undefined,
      TEST_EXCHANGE_RATES
    );
    expect(result.rawPrice).toBeCloseTo(49.99 * 45.2557, 2);
    expect(result.multiplier).toBeCloseTo(1.0, 6);
  });
});

describe('calculateRegionalPrice — PPP strategy, US base', () => {
  it('DE: same-currency formula → baseUsdPrice × pppFactor', () => {
    const result = calculateRegionalPrice(
      49.99,
      'DE',
      'ppp',
      'none',
      undefined,
      TEST_PPP_DATA,
      undefined,
      TEST_EXCHANGE_RATES
    );
    // PPP fair price in EUR: 49.99 × 0.7053 ≈ 35.25
    expect(result.rawPrice).toBeCloseTo(49.99 * 0.7053, 1);
    expect(result.multiplierSource).toBe('world-bank');
    expect(result.currencyCode).toBe('EUR');
  });

  it('TR: same-currency formula → 49.99 × 15.1551 TRY ≈ ₺757.6', () => {
    const result = calculateRegionalPrice(
      49.99,
      'TR',
      'ppp',
      'none',
      undefined,
      TEST_PPP_DATA,
      undefined,
      TEST_EXCHANGE_RATES
    );
    expect(result.rawPrice).toBeCloseTo(49.99 * 15.1551, 1);
  });

  it('IN: same-currency → 49.99 × 20.4220 INR ≈ ₹1020.9', () => {
    const result = calculateRegionalPrice(
      49.99,
      'IN',
      'ppp',
      'none',
      undefined,
      TEST_PPP_DATA,
      undefined,
      TEST_EXCHANGE_RATES
    );
    expect(result.rawPrice).toBeCloseTo(49.99 * 20.4220, 1);
  });

  it('US (base region itself): multiplier exactly 1.0 — guards against AFG-as-base inversion', () => {
    const result = calculateRegionalPrice(
      0.99,
      'US',
      'ppp',
      'none',
      undefined,
      TEST_PPP_DATA,
      undefined,
      TEST_EXCHANGE_RATES
    );
    expect(result.multiplier).toBeCloseTo(1.0, 6);
    expect(result.rawPrice).toBeCloseTo(0.99, 2);
  });
});

describe('calculateRegionalPrice — PPP strategy, mixed billing/local currency', () => {
  it('AR billed in USD: the World Bank figure is used as it is (no affordability override), with a warning', () => {
    // AR pppFactor = 400, marketRate = 100 → US-relative figure 4.0 (outside 0.1 to 2.0)
    const result = calculateRegionalPrice(
      49.99,
      'AR',
      'ppp',
      'none',
      undefined,
      TEST_PPP_DATA,
      APPLE_BILLED_IN_USD,
      TEST_EXCHANGE_RATES
    );
    expect(result.currencyCode).toBe('USD');
    expect(result.multiplier).toBeCloseTo(4.0, 6);
    expect(result.rawPrice).toBeCloseTo(49.99 * 4.0, 2);
    expect(result.multiplierSource).toBe('world-bank');
    expect(result.warnings).toEqual([expect.stringMatching(/^AR: PPP figure 4\.00x the US level is outside 0\.1 to 2\.0; .*The price was not adjusted\.$/)]);
  });
});

describe('calculateRegionalPrice — PPP, non-USD base region', () => {
  it('DE base €40 → TR target: normalises EUR→USD then PPP relative to DE', () => {
    const result = calculateRegionalPrice(
      40,
      'TR',
      'ppp',
      'none',
      undefined,
      TEST_PPP_DATA,
      undefined,
      TEST_EXCHANGE_RATES,
      'EUR',
      'DE'
    );
    // baseUsdPrice = 40 / 0.851 ≈ 47.0035
    const baseUsd = 40 / 0.851;
    // rawRealMultiplier (TR) = 15.1551 / 45.2557 ≈ 0.33488
    const trReal = 15.1551 / 45.2557;
    // baseRealMultiplier (DE) = 0.7053 / 0.851 ≈ 0.82879
    const deReal = 0.7053 / 0.851;
    const effective = trReal / deReal;
    // calculatedPrice = baseUsd × effective × TRY rate
    const expected = baseUsd * effective * 45.2557;
    expect(result.rawPrice).toBeCloseTo(expected, 1);
    expect(result.multiplier).toBeCloseTo(effective, 4);
  });

  it('US base, DE target: baseRealMultiplier = 1 cancels out — same as before', () => {
    const result = calculateRegionalPrice(
      49.99,
      'DE',
      'ppp',
      'none',
      undefined,
      TEST_PPP_DATA,
      undefined,
      TEST_EXCHANGE_RATES
    );
    // multiplier = (0.7053 / 0.851) / (1/1) ≈ 0.82879
    expect(result.multiplier).toBeCloseTo(0.7053 / 0.851, 4);
  });
});

describe('calculateRegionalPrice — Big Mac strategy', () => {
  it('returns multiplier from BIG_MAC_INDEX normalised by base region', () => {
    const result = calculateRegionalPrice(
      49.99,
      'CH', // Switzerland — known higher than US
      'bigmac',
      'none',
      undefined,
      TEST_PPP_DATA,
      undefined,
      TEST_EXCHANGE_RATES
    );
    expect(result.multiplierSource).toBe('big-mac');
    // CH big-mac multiplier > 1 because Swiss prices are higher than US
    expect(result.multiplier).toBeGreaterThan(1);
  });
});

describe('calculateRegionalPrice — Netflix strategy', () => {
  it('returns multiplier from NETFLIX_PRICE_INDEX normalised by base region', () => {
    const result = calculateRegionalPrice(
      40,
      'BR',
      'netflix',
      'none',
      undefined,
      TEST_PPP_DATA,
      undefined,
      TEST_EXCHANGE_RATES,
      'EUR',
      'DE'
    );

    const baseUsd = 40 / 0.851;
    const effective = getNetflixMultiplier('BR') / getNetflixMultiplier('DE');
    const expected = baseUsd * effective * 4.917;

    expect(result.multiplierSource).toBe('netflix');
    expect(result.multiplier).toBeCloseTo(effective, 4);
    expect(result.rawPrice).toBeCloseTo(expected, 1);
  });
});

describe('calculateRegionalPrice — custom strategy', () => {
  it('applies the user-supplied custom multiplier verbatim', () => {
    const result = calculateRegionalPrice(
      49.99,
      'DE',
      'custom',
      'none',
      0.5,
      TEST_PPP_DATA,
      undefined,
      TEST_EXCHANGE_RATES
    );
    expect(result.multiplier).toBe(0.5);
    expect(result.multiplierSource).toBe('custom');
    // 49.99 × 0.5 × 0.851 ≈ 21.27
    expect(result.rawPrice).toBeCloseTo(49.99 * 0.5 * 0.851, 1);
  });

  it('the multiplier table is the price (no index minimum)', () => {
    // The table asks for 0.99 x 0.3 x 43.41 = 12.89 TRY (below the 19 TRY minimum the old table had)
    const r = calculateRegionalPrice(0.99, 'TR', 'custom', 'none', 0.3, undefined, { TR: 'TRY' });
    expect(r.rawPrice).toBeCloseTo(0.99 * 0.3 * 43.41, 2);
    expect(r.warnings).toEqual([expect.stringMatching(/^TR: no exchange rate for TRY in the live exchange rates; used PricingKit's built-in fallback rate/)]);
  });

  it('in another billing currency too', () => {
    // Billed in USD the table gives 1.99 x 0.3 = 0.597 USD (the old GB minimum was 0.79 GBP)
    const r = calculateRegionalPrice(1.99, 'GB', 'custom', 'none', 0.3, undefined, { GB: 'USD' });
    expect(r.rawPrice).toBeCloseTo(1.99 * 0.3, 2); // 0.60, not 1.08
    expect(r.warnings).toBeUndefined();
  });
});

describe('calculateRegionalPrice — no index minimum price (PRI-179)', () => {
  // Board decision on PRI-179: the index figure, then rounding and snapping; the stores' own minimums apply
  it('a weak-currency territory (UG, billed in USD) gets the plain index figure, no raise warning', () => {
    const rates = { base: 'USD', fetchedAt: '2026-12-12T00:00:00Z', rates: { USD: 1, UGX: 3600 } };
    const r = calculateRegionalPrice(0.99, 'UG', 'ppp', 'none', undefined, undefined, { UG: 'USD' }, rates);
    expect(r.rawPrice).toBe(0.35); // 0.99 x 0.35 = 0.3465 USD, to the cent
    expect(r.warnings).toBeUndefined();
  });

  it('a price below the old local minimum is not raised (TR, direct)', () => {
    // 0.10 USD -> 4.34 TRY; the old table's minimum was 19 TRY
    const r = calculateRegionalPrice(0.1, 'TR', 'direct', 'none', undefined, undefined, { TR: 'TRY' });
    expect(r.rawPrice).toBe(4.34);
    expect(r.warnings).toEqual([expect.stringMatching(/^TR: no exchange rate for TRY in the live exchange rates; used PricingKit's built-in fallback rate/)]);
  });

  it('no "not enforced" warning when the local currency has no rate', () => {
    const rates = { base: 'USD', fetchedAt: '2026-12-12T00:00:00Z', rates: { USD: 1 } };
    const r = calculateRegionalPrice(0.01, 'SL', 'direct', 'none', undefined, undefined, { SL: 'USD' }, rates);
    expect(r.rawPrice).toBe(0.01);
    expect(r.warnings).toBeUndefined();
  });
});

describe('calculateRegionalPrice — free price', () => {
  it('basePrice = 0 returns rawPrice 0 (skips multiplier math)', () => {
    const result = calculateRegionalPrice(
      0,
      'DE',
      'ppp',
      'nearest-99',
      undefined,
      TEST_PPP_DATA,
      undefined,
      TEST_EXCHANGE_RATES
    );
    expect(result.rawPrice).toBe(0);
    // Free path returns multiplier as the identity (1) — exits before any math
    expect(result.multiplier).toBe(1);
  });
});

describe('calculateRegionalPrice — rounding modes', () => {
  it('nearest-99: 12.34 → 11.99 (closest .99 ending)', () => {
    const result = calculateRegionalPrice(
      12.34,
      'US',
      'direct',
      'nearest-99',
      undefined,
      TEST_PPP_DATA,
      undefined,
      TEST_EXCHANGE_RATES
    );
    expect(result.rawPrice).toBe(11.99);
  });

  it('nearest-99: 0.50 → 0.99 (floor-clamped)', () => {
    const result = calculateRegionalPrice(
      0.50,
      'US',
      'direct',
      'nearest-99',
      undefined,
      TEST_PPP_DATA,
      undefined,
      TEST_EXCHANGE_RATES
    );
    expect(result.rawPrice).toBe(0.99);
  });

  it('round-up: 12.34 → 12.99 (next .99)', () => {
    const result = calculateRegionalPrice(
      12.34,
      'US',
      'direct',
      'round-up',
      undefined,
      TEST_PPP_DATA,
      undefined,
      TEST_EXCHANGE_RATES
    );
    expect(result.rawPrice).toBe(12.99);
  });

  it('round-up: 0.50 → 0.99 (next .99)', () => {
    const result = calculateRegionalPrice(
      0.50,
      'US',
      'direct',
      'round-up',
      undefined,
      TEST_PPP_DATA,
      undefined,
      TEST_EXCHANGE_RATES
    );
    expect(result.rawPrice).toBe(0.99);
  });

  it('round-up: 2.99 → 2.99 (already .99, no-op)', () => {
    const result = calculateRegionalPrice(
      2.99,
      'US',
      'direct',
      'round-up',
      undefined,
      TEST_PPP_DATA,
      undefined,
      TEST_EXCHANGE_RATES
    );
    expect(result.rawPrice).toBe(2.99);
  });

  it('round-up: 1.46 → 1.99 (regression: was bugged in charm mode)', () => {
    // PPP-style: base 2.99 USD × 0.49 ≈ 1.46. Apple AL bug context.
    const result = calculateRegionalPrice(
      2.99,
      'US',
      'custom',
      'round-up',
      0.49,
      TEST_PPP_DATA,
      undefined,
      TEST_EXCHANGE_RATES
    );
    // 2.99 × 0.49 = 1.4651 → round-up → 1.99
    expect(result.rawPrice).toBe(1.99);
  });

  it('nearest-tier: 1.46 → 1.49 when tier list provided', () => {
    const result = calculateRegionalPrice(
      2.99,
      'US',
      'custom',
      'nearest-tier',
      0.49,
      TEST_PPP_DATA,
      undefined,
      TEST_EXCHANGE_RATES,
      'USD',
      'US',
      () => [{ price: 0.99 }, { price: 1.49 }, { price: 1.99 }]
    );
    expect(result.rawPrice).toBe(1.49);
  });

  it('nearest-tier without tiers falls back to nearest-99', () => {
    const result = calculateRegionalPrice(
      2.99,
      'US',
      'custom',
      'nearest-tier',
      0.49,
      TEST_PPP_DATA,
      undefined,
      TEST_EXCHANGE_RATES
    );
    // No callback → falls back to nearest-99 (1.46 → 0.99)
    expect(result.rawPrice).toBe(0.99);
  });

  it('none: 12.34 → unchanged (after .01 epsilon round)', () => {
    const result = calculateRegionalPrice(
      12.34,
      'US',
      'direct',
      'none',
      undefined,
      TEST_PPP_DATA,
      undefined,
      TEST_EXCHANGE_RATES
    );
    expect(result.rawPrice).toBeCloseTo(12.34, 2);
  });
});

describe('calculateRegionalPrice — unknown / fallback regions', () => {
  it('unknown region uses default static entry, returns USD billing fallback', () => {
    const result = calculateRegionalPrice(
      49.99,
      'XX',
      'ppp',
      'none',
      undefined,
      TEST_PPP_DATA,
      undefined,
      TEST_EXCHANGE_RATES
    );
    // Unknown → no dynamic entry → static fallback: pppMultiplier 0.5 / basePppMultiplier 1.0 → 0.5
    expect(result.multiplier).toBeCloseTo(0.5, 6);
    expect(result.multiplierSource).toBe('static');
  });
});

describe('calculateBulkPrices', () => {
  it('returns one entry per region in order', () => {
    const regions = ['US', 'DE', 'TR', 'IN'];
    const result = calculateBulkPrices(
      49.99,
      regions,
      'ppp',
      'none',
      undefined,
      TEST_PPP_DATA,
      undefined,
      TEST_EXCHANGE_RATES
    );
    expect(result).toHaveLength(4);
    expect(result.map((r) => r.regionCode)).toEqual(regions);
  });

  it('empty regionCodes returns empty array', () => {
    const result = calculateBulkPrices(
      49.99,
      [],
      'ppp',
      'none',
      undefined,
      TEST_PPP_DATA,
      undefined,
      TEST_EXCHANGE_RATES
    );
    expect(result).toEqual([]);
  });

  it('customMultipliers map applied per-region (custom strategy)', () => {
    const result = calculateBulkPrices(
      100,
      ['DE', 'TR'],
      'custom',
      'none',
      { DE: 0.5, TR: 0.25 },
      TEST_PPP_DATA,
      undefined,
      TEST_EXCHANGE_RATES
    );
    expect(result[0].multiplier).toBe(0.5);
    expect(result[1].multiplier).toBe(0.25);
  });
});

describe('calculateNewPrice', () => {
  const baseMoney = (value: number, currency = 'USD'): Money => {
    const units = Math.floor(value);
    const nanos = Math.round((value - units) * 1_000_000_000);
    return {
      currencyCode: currency,
      units: units.toString(),
      nanos: nanos > 0 ? nanos : undefined,
    };
  };

  it('fixed: replaces with the specified value', () => {
    const result = calculateNewPrice(baseMoney(50), { type: 'fixed', value: 9.99 });
    expect(result.currencyCode).toBe('USD');
    expect(result.units).toBe('9');
    expect(result.nanos).toBe(990_000_000);
  });

  it('fixed: exact decimal, no float drift (0.29 stays 0.29, 1.15 stays 1.15)', () => {
    expect(calculateNewPrice(baseMoney(50), { type: 'fixed', value: 0.29 })).toEqual({ currencyCode: 'USD', units: '0', nanos: 290_000_000 });
    expect(calculateNewPrice(baseMoney(50), { type: 'fixed', value: 1.15 })).toEqual({ currencyCode: 'USD', units: '1', nanos: 150_000_000 });
    expect(calculateNewPrice(baseMoney(1000, 'JPY'), { type: 'fixed', value: 480 })).toEqual({ currencyCode: 'JPY', units: '480', nanos: undefined });
  });

  it('fixed: refuses an amount with more decimals than the currency has, never rounds it', () => {
    expect(() => calculateNewPrice(baseMoney(50), { type: 'fixed', value: 4.999 })).toThrow(/USD.*2 decimals/);
    expect(() => calculateNewPrice(baseMoney(1000, 'JPY'), { type: 'fixed', value: 100.5 })).toThrow(/JPY.*no decimals/);
  });

  it('percentage +10 on $50 → $55', () => {
    const result = calculateNewPrice(baseMoney(50), { type: 'percentage', value: 10 });
    expect(result.units).toBe('55');
  });

  it('percentage -50 on $50 → $25', () => {
    const result = calculateNewPrice(baseMoney(50), { type: 'percentage', value: -50 });
    expect(result.units).toBe('25');
  });

  it('percentage +10 on $9.99 → $10.99, rounded half-up to the currency scale', () => {
    const result = calculateNewPrice({ currencyCode: 'USD', units: '9', nanos: 990_000_000 }, { type: 'percentage', value: 10 });
    expect(result).toEqual({ currencyCode: 'USD', units: '10', nanos: 990_000_000 });
  });

  it('percentage -15 on €4.99 → €4.24 (4.2415), never more than two decimals', () => {
    const result = calculateNewPrice({ currencyCode: 'EUR', units: '4', nanos: 990_000_000 }, { type: 'percentage', value: -15 });
    expect(result).toEqual({ currencyCode: 'EUR', units: '4', nanos: 240_000_000 });
  });

  it('percentage rounds half-up exactly, without float error (1.15 +10% = 1.265 → 1.27)', () => {
    const result = calculateNewPrice({ currencyCode: 'USD', units: '1', nanos: 150_000_000 }, { type: 'percentage', value: 10 });
    expect(result).toEqual({ currencyCode: 'USD', units: '1', nanos: 270_000_000 });
  });

  it('percentage keeps the result within scale for every cent amount', () => {
    for (let cents = 1; cents <= 2000; cents += 7) {
      for (const value of [-33.3, -15, 7.5, 10, 12.345]) {
        const price = { currencyCode: 'GBP', units: String(Math.floor(cents / 100)), nanos: (cents % 100) * 10_000_000 || undefined };
        const result = calculateNewPrice(price, { type: 'percentage', value });
        expect((result.nanos ?? 0) % 10_000_000).toBe(0);
      }
    }
  });

  it('percentage on a zero-decimal currency gives a whole number (¥120 +10% → ¥132, ¥125 +10% = 137.5 → ¥138)', () => {
    expect(calculateNewPrice({ currencyCode: 'JPY', units: '120' }, { type: 'percentage', value: 10 })).toEqual({ currencyCode: 'JPY', units: '132', nanos: undefined });
    expect(calculateNewPrice({ currencyCode: 'JPY', units: '125' }, { type: 'percentage', value: 10 })).toEqual({ currencyCode: 'JPY', units: '138', nanos: undefined });
  });

  it('round 0.99 on 12.34 → 11.99 (rounds down, never raises)', () => {
    const result = calculateNewPrice(baseMoney(12.34), { type: 'round', roundTo: 0.99 });
    expect(result.units).toBe('11');
    expect(result.nanos).toBe(990_000_000);
  });

  it('round 0.99 on 12.00 → 11.99, not 12.99', () => {
    const result = calculateNewPrice(baseMoney(12), { type: 'round', roundTo: 0.99 });
    expect(result.units).toBe('11');
    expect(result.nanos).toBe(990_000_000);
  });

  it('round 0.99 on 12.99 leaves it unchanged', () => {
    const result = calculateNewPrice(baseMoney(12.99), { type: 'round', roundTo: 0.99 });
    expect(result.units).toBe('12');
    expect(result.nanos).toBe(990_000_000);
  });

  it('round never raises a price', () => {
    for (const value of [0.99, 1, 1.5, 4.49, 9.98, 10, 99.99, 100]) {
      const result = calculateNewPrice(baseMoney(value), { type: 'round', roundTo: 0.99 });
      const amount = parseFloat(result.units) + (result.nanos ?? 0) / 1_000_000_000;
      expect(amount).toBeLessThanOrEqual(value + 1e-9);
    }
  });

  it('round on a price below the ending keeps it unchanged rather than going to zero', () => {
    const result = calculateNewPrice(baseMoney(0.5), { type: 'round', roundTo: 0.99 });
    expect(result.units).toBe('0');
    expect(result.nanos).toBe(500_000_000);
  });

  it('round on JPY 1234 → 1190 with no fractional part', () => {
    const result = calculateNewPrice(
      { currencyCode: 'JPY', units: '1234' },
      { type: 'round', roundTo: 0.99 }
    );
    expect(result.currencyCode).toBe('JPY');
    expect(result.units).toBe('1190');
    expect(result.nanos).toBeUndefined();
  });

  it('round on JPY 250 → 249 and on KRW 50 → 50', () => {
    expect(
      calculateNewPrice({ currencyCode: 'JPY', units: '250' }, { type: 'round' }).units
    ).toBe('249');
    const krw = calculateNewPrice({ currencyCode: 'KRW', units: '50' }, { type: 'round' });
    expect(krw.units).toBe('50');
    expect(krw.nanos).toBeUndefined();
  });

  it('percentage on JPY yields a whole number', () => {
    const result = calculateNewPrice(
      { currencyCode: 'JPY', units: '1234' },
      { type: 'percentage', value: 10 }
    );
    expect(result.units).toBe('1357');
    expect(result.nanos).toBeUndefined();
  });

  it('percentage -200 on $50 → clamped to $0', () => {
    const result = calculateNewPrice(baseMoney(50), { type: 'percentage', value: -200 });
    expect(result.units).toBe('0');
    expect(result.nanos).toBeUndefined();
  });

  it('invalid units string throws', () => {
    expect(() =>
      calculateNewPrice(
        { currencyCode: 'USD', units: 'not-a-number' },
        { type: 'fixed', value: 9.99 }
      )
    ).toThrow();
  });

  it('preserves currency code through transformation', () => {
    const result = calculateNewPrice(
      { currencyCode: 'GBP', units: '20' },
      { type: 'percentage', value: 10 }
    );
    expect(result.currencyCode).toBe('GBP');
  });
});

describe('calculateRegionalPrice — missing exchange rate', () => {
  const ratesWithoutEur = {
    ...TEST_EXCHANGE_RATES,
    rates: Object.fromEntries(
      Object.entries(TEST_EXCHANGE_RATES.rates).filter(([code]) => code !== 'EUR')
    ),
  };

  it('flags the region instead of pricing at USD parity', () => {
    // Billing currency with no dynamic or fallback rate
    const result = calculateRegionalPrice(
      49.99,
      'DE',
      'direct',
      'none',
      undefined,
      TEST_PPP_DATA,
      { DE: 'ZZZ' },
      TEST_EXCHANGE_RATES
    );
    expect(result.error).toBe('MISSING_EXCHANGE_RATE');
    expect(result.errorMessage).toMatch(/ZZZ/);
    expect(result.rawPrice).toBe(0);
    expect(result.rawPrice).not.toBeCloseTo(49.99, 2);
  });

  it('flags every strategy, not just direct', () => {
    for (const strategy of ['ppp', 'bigmac', 'netflix', 'custom'] as const) {
      const result = calculateRegionalPrice(
        49.99,
        'DE',
        strategy,
        'none',
        1,
        TEST_PPP_DATA,
        { DE: 'ZZZ' },
        TEST_EXCHANGE_RATES
      );
      expect(result.error).toBe('MISSING_EXCHANGE_RATE');
    }
  });

  it('flags regions when the base currency has no rate', () => {
    const result = calculateRegionalPrice(
      49.99,
      'US',
      'direct',
      'none',
      undefined,
      TEST_PPP_DATA,
      undefined,
      TEST_EXCHANGE_RATES,
      'ZZZ',
      'DE'
    );
    expect(result.error).toBe('MISSING_EXCHANGE_RATE');
  });

  it('without a store conversion, falls back to the built-in rate and says so', () => {
    const result = calculateRegionalPrice(
      49.99,
      'DE',
      'direct',
      'none',
      undefined,
      TEST_PPP_DATA,
      undefined,
      ratesWithoutEur
    );
    expect(result.error).toBeUndefined();
    expect(result.exchangeRate).toBe(FALLBACK_EXCHANGE_RATES.EUR);
    expect(result.exchangeRateSource).toBe('fallback');
    expect(result.warnings).toContainEqual(expect.stringMatching(/^DE: no exchange rate for EUR in the live exchange rates; used PricingKit's built-in fallback rate \(2026-02-01\)/));
  });

  it('a live rate carries no rate warning', () => {
    const result = calculateRegionalPrice(49.99, 'DE', 'direct', 'none', undefined, TEST_PPP_DATA, undefined, TEST_EXCHANGE_RATES);
    expect(result.exchangeRateSource).toBe('live');
    expect(result.warnings ?? []).not.toContainEqual(expect.stringMatching(/exchange rate/));
  });
  it('a free price is still 0 without a rate and is not flagged', () => {
    const result = calculateRegionalPrice(
      0,
      'DE',
      'direct',
      'none',
      undefined,
      TEST_PPP_DATA,
      { DE: 'ZZZ' },
      TEST_EXCHANGE_RATES
    );
    expect(result.error).toBeUndefined();
    expect(result.rawPrice).toBe(0);
  });

  it('calculateBulkPrices keeps flagged regions; filterApplicablePrices drops them', () => {
    const result = calculateBulkPrices(
      49.99,
      ['US', 'DE'],
      'direct',
      'none',
      undefined,
      TEST_PPP_DATA,
      { US: 'USD', DE: 'ZZZ' },
      TEST_EXCHANGE_RATES
    );
    expect(result).toHaveLength(2);
    expect(result[1].error).toBe('MISSING_EXCHANGE_RATE');
    expect(filterApplicablePrices(result).map((r) => r.regionCode)).toEqual(['US']);
  });
});

describe('calculateRegionalPrice — no live rate: store conversion, then fallback (never skipped)', () => {
  const ratesWithoutEur = {
    ...TEST_EXCHANGE_RATES,
    rates: Object.fromEntries(Object.entries(TEST_EXCHANGE_RATES.rates).filter(([code]) => code !== 'EUR')),
  };
  const play = (regions: Record<string, { currency: string; unitsPerUsd: number }>) => ({ store: { store: 'google-play' as const, regions } });

  it("uses the store's own conversion for a currency the live rates lack, and names it", () => {
    const result = calculateRegionalPrice(10, 'DE', 'direct', 'none', undefined, TEST_PPP_DATA, { DE: 'ZZZ' }, TEST_EXCHANGE_RATES, 'USD', 'US', undefined, play({ DE: { currency: 'ZZZ', unitsPerUsd: 3 } }));
    expect(result.error).toBeUndefined();
    expect(result.rawPrice).toBeCloseTo(30, 6);
    expect(result.exchangeRate).toBe(3);
    expect(result.exchangeRateSource).toBe('store');
    expect(result.warnings).toContainEqual("DE: no exchange rate for ZZZ in the live exchange rates; used Google Play's own price conversion (1 USD = 3 ZZZ)");
  });

  it('prefers the store conversion to the fallback table by default', () => {
    const result = calculateRegionalPrice(10, 'DE', 'direct', 'none', undefined, TEST_PPP_DATA, undefined, ratesWithoutEur, 'USD', 'US', undefined, play({ DE: { currency: 'EUR', unitsPerUsd: 0.9 } }));
    expect(result.exchangeRate).toBe(0.9);
    expect(result.exchangeRateSource).toBe('store');
  });

  it("order ['fallback', 'store'] (the CLI) tries the fallback table first", () => {
    const opts = { ...play({ DE: { currency: 'EUR', unitsPerUsd: 0.9 }, XX: { currency: 'ZZZ', unitsPerUsd: 5 } }), order: ['fallback', 'store'] as const, primaryLabel: "the spec's exchangeRates" };
    const eur = calculateRegionalPrice(10, 'DE', 'direct', 'none', undefined, undefined, undefined, ratesWithoutEur, 'USD', 'US', undefined, opts);
    expect(eur.exchangeRateSource).toBe('fallback');
    expect(eur.warnings).toContainEqual(expect.stringMatching(/^DE: no exchange rate for EUR in the spec's exchangeRates; used PricingKit's built-in fallback rate/));
    const zzz = calculateRegionalPrice(10, 'XX', 'direct', 'none', undefined, undefined, { XX: 'ZZZ' }, ratesWithoutEur, 'USD', 'US', undefined, opts);
    expect(zzz.exchangeRateSource).toBe('store');
    expect(zzz.rawPrice).toBeCloseTo(50, 6);
  });

  it("ignores a store rate for another currency than the region's (it must be the same money)", () => {
    const result = calculateRegionalPrice(10, 'DE', 'direct', 'none', undefined, undefined, { DE: 'ZZZ' }, TEST_EXCHANGE_RATES, 'USD', 'US', undefined, play({ DE: { currency: 'EUR', unitsPerUsd: 0.9 } }));
    expect(result.error).toBe('MISSING_EXCHANGE_RATE');
  });

  it("another region billed in the same currency lends its store rate", () => {
    const result = calculateRegionalPrice(10, 'DE', 'direct', 'none', undefined, undefined, { DE: 'ZZZ' }, TEST_EXCHANGE_RATES, 'USD', 'US', undefined, play({ FR: { currency: 'ZZZ', unitsPerUsd: 2 } }));
    expect(result.rawPrice).toBeCloseTo(20, 6);
    expect(result.exchangeRateSource).toBe('store');
  });

  it('converts the base currency with the store rate too, and warns', () => {
    const result = calculateRegionalPrice(30, 'US', 'direct', 'none', undefined, undefined, undefined, TEST_EXCHANGE_RATES, 'ZZZ', 'XX', undefined, play({ XX: { currency: 'ZZZ', unitsPerUsd: 3 } }));
    expect(result.error).toBeUndefined();
    expect(result.rawPrice).toBeCloseTo(10, 6);
    expect(result.warnings).toContainEqual("US: no exchange rate for ZZZ in the live exchange rates; used Google Play's own price conversion (1 USD = 3 ZZZ)");
  });

  it('App Store equalizations are named as such', () => {
    const result = calculateRegionalPrice(10, 'DEU', 'direct', 'none', undefined, undefined, { DEU: 'ZZZ' }, undefined, 'USD', 'USA', undefined, { store: { store: 'app-store', regions: { DEU: { currency: 'ZZZ', unitsPerUsd: 2 } } } });
    expect(result.warnings).toContainEqual("DEU: no exchange rate for ZZZ in the live exchange rates; used the App Store's price equalizations (1 USD = 2 ZZZ)");
  });

  it('only with no live, store or fallback rate is the region left for a manual price', () => {
    const result = calculateRegionalPrice(10, 'DE', 'direct', 'none', undefined, undefined, { DE: 'ZZZ' }, TEST_EXCHANGE_RATES, 'USD', 'US', undefined, play({}));
    expect(result.error).toBe('MISSING_EXCHANGE_RATE');
    expect(result.rawPrice).toBe(0);
    expect(result.errorMessage).toBe("No exchange rate for ZZZ in the live exchange rates, Google Play's own price conversion or PricingKit's built-in fallback rates: set this price by hand");
  });
});

describe('calculateRegionalPrice — index figures used as they are (no clamp)', () => {
  const base = { source: 'world-bank' as const };
  // IN base, CH target: static PPP 0.22 and 1.23, so CH is 1.23 / 0.22 ≈ 5.59x on every PPP path
  const rates = { base: 'USD', fetchedAt: '2026-12-12T00:00:00Z', rates: { USD: 1, INR: 100, CHF: 0.8 } };
  const inToCh = (strategy: 'ppp' | 'bigmac' | 'netflix', dynamic?: Parameters<typeof calculateRegionalPrice>[5]) =>
    calculateRegionalPrice(1000, 'CH', strategy, 'none', undefined, dynamic, { CH: 'CHF' }, rates, 'INR', 'IN');

  it('IN -> CH with World Bank data: the normalised ratio is not clamped', () => {
    const result = inToCh('ppp', {
      // PPP factor / market rate: IN 22 / 100 = 0.22, CH 1.23 / 1 = 1.23
      IN: { ...base, pppMultiplier: 0.22, pppConversionFactor: 22, marketExchangeRate: 100 },
      CH: { ...base, pppMultiplier: 1.23, pppConversionFactor: 1.23, marketExchangeRate: 1 },
    });
    expect(result.multiplierSource).toBe('world-bank');
    expect(result.multiplier).toBeCloseTo(1.23 / 0.22, 6);
    // 1000 INR = 10 USD, x 5.59, x 0.8 CHF/USD
    expect(result.rawPrice).toBeCloseTo(10 * (1.23 / 0.22) * 0.8, 2);
    expect(result.warnings).toBeUndefined();
  });

  it('IN -> CH with the static PPP index gives the same multiplier', () => {
    const result = inToCh('ppp');
    expect(result.multiplierSource).toBe('static');
    expect(result.multiplier).toBeCloseTo(1.23 / 0.22, 6);
    expect(result.rawPrice).toBeCloseTo(10 * (1.23 / 0.22) * 0.8, 2);
  });

  it('IN -> CH with Big Mac and Netflix: the index ratio, unclamped', () => {
    const bigMac = inToCh('bigmac');
    expect(bigMac.multiplier).toBeCloseTo(1.38 / 0.45, 6);
    expect(bigMac.multiplier).toBeGreaterThan(2);
    const netflix = inToCh('netflix');
    expect(netflix.multiplier).toBeCloseTo(getNetflixMultiplier('CH') / getNetflixMultiplier('IN'), 6);
    expect(netflix.multiplier).toBeGreaterThan(2);
  });

  it('a very high World Bank figure is used as it is, with a warning naming the region and figure', () => {
    const result = calculateRegionalPrice(
      10,
      'DE',
      'ppp',
      'none',
      undefined,
      {
        US: { ...base, pppMultiplier: 1, pppConversionFactor: 1, marketExchangeRate: 1 },
        // 50 EUR per intl $ at 0.851 EUR/USD → figure ≈ 58.75
        DE: { ...base, pppMultiplier: 1, pppConversionFactor: 50, marketExchangeRate: 0.851 },
      },
      undefined,
      TEST_EXCHANGE_RATES
    );
    expect(result.multiplier).toBeCloseTo(50 / 0.851, 6);
    expect(result.rawPrice).toBeCloseTo(10 * (50 / 0.851) * 0.851, 6);
    expect(result.warnings).toEqual([
      'DE: PPP figure 58.75x the US level is outside 0.1 to 2.0; the figure may be off, for example if the currency moved a lot since the PPP data year. The price was not adjusted.',
    ]);
  });

  it('a very low World Bank figure is used as it is, with a warning', () => {
    const result = calculateRegionalPrice(
      10,
      'DE',
      'ppp',
      'none',
      undefined,
      {
        US: { ...base, pppMultiplier: 1, pppConversionFactor: 1, marketExchangeRate: 1 },
        DE: { ...base, pppMultiplier: 1, pppConversionFactor: 0.001, marketExchangeRate: 0.851 },
      },
      undefined,
      TEST_EXCHANGE_RATES
    );
    expect(result.multiplier).toBeCloseTo(0.001 / 0.851, 9);
    expect(result.warnings).toEqual([expect.stringMatching(/^DE: PPP figure 0\.0012x the US level is outside 0\.1 to 2\.0;/)]);
  });

  it('the warning is about the region\'s own figure against the US, not the ratio to the base', () => {
    // CH is 5.59x the IN base but 1.23x the US: no warning
    expect(inToCh('ppp').warnings).toBeUndefined();
    // Big Mac CH 1.38x the US: no warning either
    expect(inToCh('bigmac').warnings).toBeUndefined();
  });

  it('stale PPP data gets a warning and an unchanged price', () => {
    const dynamic = {
      US: { ...base, pppMultiplier: 1, pppConversionFactor: 1, marketExchangeRate: 1 },
      DE: { ...base, pppMultiplier: 0.8, pppConversionFactor: 0.68, marketExchangeRate: 0.851 },
    };
    const fresh = calculateRegionalPrice(10, 'DE', 'ppp', 'none', undefined, dynamic, undefined, TEST_EXCHANGE_RATES);
    const stale = calculateRegionalPrice(10, 'DE', 'ppp', 'none', undefined, { ...dynamic, DE: { ...dynamic.DE, pppYear: 2019, pppStale: true } }, undefined, TEST_EXCHANGE_RATES);
    expect(stale.rawPrice).toBe(fresh.rawPrice);
    expect(fresh.warnings).toBeUndefined();
    expect(stale.warnings).toEqual(['DE: PPP data from 2019 is older than the staleness limit; the price may be off if prices or the currency moved since.']);
  });

  it('a region with no static PPP figure uses the default and says so', () => {
    const result = calculateRegionalPrice(10, 'VE', 'ppp', 'none', undefined, undefined, { VE: 'USD' }, TEST_EXCHANGE_RATES);
    expect(result.multiplier).toBe(0.5);
    expect(result.warnings).toEqual(['VE: no PPP figure in the built-in index; the default multiplier 0.5 was used. Check this price.']);
  });
});
