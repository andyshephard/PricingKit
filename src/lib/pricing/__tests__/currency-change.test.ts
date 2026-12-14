import { describe, it, expect } from 'vitest';
import {
  basePriceOps,
  buildChangeSet,
  checkChangeSetRules,
  computeIdempotencyKey,
  currencyChanges,
  describeCurrencyChange,
  invertOp,
  specTargets,
  type BasePriceOp,
  type ProductPriceState,
  type ProductRef,
} from '@/lib/pricing';

const product: ProductRef = { platform: 'google', type: 'subscription', productId: 'pro', basePlanId: 'monthly' };
const app = { packageName: 'com.example.app' };

// Play moved AR to USD; the stored price is still ARS
function state(): ProductPriceState {
  return {
    product,
    capturedAt: '2026-12-11T00:00:00Z',
    territories: {
      US: { territory: 'US', currency: 'USD', current: { currency: 'USD', amount: '9.99' } },
      AR: { territory: 'AR', currency: 'USD', current: { currency: 'ARS', amount: '9999' } },
    },
  };
}

describe('currencyChanges', () => {
  it('lists territories whose stored price is in another currency than they are billed in now', () => {
    const changes = currencyChanges(state());
    expect(changes).toEqual([{ territory: 'AR', from: 'ARS', to: 'USD', current: { currency: 'ARS', amount: '9999' } }]);
    expect(describeCurrencyChange(changes[0])).toBe('AR: billing now in USD (was ARS 9999)');
  });
});

describe('spec targets for a changed-currency territory', () => {
  it('prices a strategy target in the new currency', () => {
    const { targets } = specTargets({ product, targets: { type: 'strategy', strategy: 'direct', base: { territory: 'US', amount: '9.99' }, rounding: 'none' } }, state());
    expect(targets.AR).toEqual({ currency: 'USD', amount: '9.99' });
  });

  it('reads a bare fixed amount as the old currency and converts it with the built-in rates, with a warning', () => {
    const bare = specTargets({ product, targets: { type: 'fixed', prices: { AR: '14561.1' } } }, state());
    expect(bare.skipped).toEqual([]);
    // 14561.1 ARS at the built-in 1456.11 ARS per USD, rounded to cents (Play)
    expect(bare.targets.AR).toEqual({ currency: 'USD', amount: '10' });
    expect(bare.warnings).toEqual([
      {
        territory: 'AR',
        message: expect.stringMatching(/^billing now in USD \(was ARS 9999\); the fixed price 14561\.1 was read as ARS and converted ARS 14561\.1 to USD 10(\.00)? at 1 USD = 1456\.11 ARS \(PricingKit's built-in fallback rates \(\d{4}-\d{2}-\d{2}\)\)$/),
      },
    ]);
    expect(bare.referenceData).toEqual(['fallbackExchangeRates']);
    const inOld = specTargets({ product, targets: { type: 'fixed', prices: { AR: { amount: '14561.1', currency: 'ARS' } } } }, state());
    expect(inOld.targets.AR).toEqual({ currency: 'USD', amount: '10' });
    const explicit = specTargets({ product, targets: { type: 'fixed', prices: { AR: { amount: '4.99', currency: 'USD' } } } }, state());
    expect(explicit.targets.AR).toEqual({ currency: 'USD', amount: '4.99' });
    expect(explicit.warnings).toBeUndefined();
  });

  it("converts the old currency's price for percentOfCurrent, then takes the percentage (the spec's rates first)", () => {
    const result = specTargets({ product, targets: { type: 'percentOfCurrent', percent: '110', exchangeRates: { ARS: '1000' }, exchangeRatesAsOf: '2026-12-01' } }, state());
    expect(result.skipped).toEqual([]);
    // 9999 ARS / 1000 = 9.999 USD, x 1.1 = 10.9989 -> 11.00 (USD has 2 decimals)
    expect(result.targets.AR).toEqual({ currency: 'USD', amount: '11' });
    expect(result.targets.US).toEqual({ currency: 'USD', amount: '10.99' });
    expect(result.warnings).toEqual([
      { territory: 'AR', message: "billing now in USD (was ARS 9999); converted ARS 9999 to USD 9.999 at 1 USD = 1000 ARS (the spec's exchangeRates of 2026-12-01), then took 110% of it" },
    ]);
    expect(result.referenceData).toEqual(['exchangeRates']);
  });

  it("asks for the store's own conversion when neither the spec nor the fallback table has a rate, and converts with it", () => {
    // Play moved AR to XQQ, which no built-in table knows
    const moved: ProductPriceState = { ...state(), territories: { AR: { territory: 'AR', currency: 'XQQ', current: { currency: 'ARS', amount: '9999' } } } };
    const entry = { product, targets: { type: 'percentOfCurrent' as const, percent: '100', exchangeRates: { ARS: '1000' } } };
    const first = specTargets(entry, moved);
    expect(first.needsStoreRates).toEqual(['AR']);
    expect(first.targets.AR).toBeUndefined();

    const second = specTargets(entry, moved, { storeRates: { store: 'google-play', regions: { AR: { currency: 'XQQ', unitsPerUsd: 2 } } } });
    expect(second.needsStoreRates).toBeUndefined();
    expect(second.skipped).toEqual([]);
    // 9999 ARS / 1000 x 2 = XQQ 19.998 -> 20 (2 decimals)
    expect(second.targets.AR).toEqual({ currency: 'XQQ', amount: '20' });
    expect(second.warnings?.[0].message).toContain("the spec's exchangeRates; Google Play's own price conversion");
  });

  it('skips only when no source has a rate, even with the store conversion read (never a rate of 1)', () => {
    const odd: ProductPriceState = { ...state(), territories: { AR: { territory: 'AR', currency: 'USD', current: { currency: 'XYZ', amount: '5' } } } };
    const result = specTargets({ product, targets: { type: 'percentOfCurrent', percent: '110' } }, odd, { storeRates: { store: 'google-play', regions: {} } });
    expect(result.targets.AR).toBeUndefined();
    expect(result.needsStoreRates).toBeUndefined();
    expect(result.skipped).toEqual([expect.objectContaining({ territory: 'AR', reason: 'CURRENCY_MISMATCH', detail: expect.stringMatching(/no exchange rate from XYZ to USD/) })]);
  });
});

describe('plans and undo', () => {
  it('plans an op from the old currency to the new one, with a warning that names the region', () => {
    const changeSet = buildChangeSet({ app, products: [{ state: state(), targets: { AR: { currency: 'USD', amount: '4.99' } } }] });
    const [op] = basePriceOps(changeSet);
    expect(op).toMatchObject({ kind: 'setPrice', before: { currency: 'ARS', amount: '9999' }, after: { currency: 'USD', amount: '4.99' } });
    expect(changeSet.warnings).toEqual([{ opId: op.id, message: expect.stringMatching(/^AR: billing now in USD \(was ARS 9999\)\. This op sets its first price in USD/) }]);
  });

  it('allows a currency change only on a Google Play price set', () => {
    const changeSet = buildChangeSet({ app, products: [{ state: state(), targets: { AR: { currency: 'USD', amount: '4.99' } } }] });
    expect(checkChangeSetRules(changeSet)).toEqual([]);
    const appleOp: Omit<BasePriceOp, 'idempotencyKey'> = {
      id: 'op-0001',
      kind: 'setPrice',
      platform: 'apple',
      target: { product: { platform: 'apple', type: 'subscription', id: '1' }, territory: 'BG' },
      before: { currency: 'BGN', amount: '9.99', pricePointId: 'a' },
      after: { currency: 'EUR', amount: '4.99', pricePointId: 'b' },
      options: { preserveCurrentPrice: true },
    };
    const apple = { ...changeSet, app: { bundleId: 'com.example.app' }, ops: [{ ...appleOp, idempotencyKey: computeIdempotencyKey(appleOp) }] };
    expect(checkChangeSetRules(apple as typeof changeSet)).toContain('op op-0001: before and after currencies differ');
  });

  it("can't undo a currency change: the store no longer takes the old currency", () => {
    const changeSet = buildChangeSet({ app, products: [{ state: state(), targets: { AR: { currency: 'USD', amount: '4.99' } } }] });
    expect(invertOp(basePriceOps(changeSet)[0])).toEqual({ notReversible: expect.stringMatching(/AR is billed in USD now; its old price 9999 ARS can't be restored/) });
  });
});
