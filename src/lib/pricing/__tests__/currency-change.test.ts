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

  it('takes a fixed price only with the new currency spelled out', () => {
    const bare = specTargets({ product, targets: { type: 'fixed', prices: { AR: '4.99' } } }, state());
    expect(bare.targets.AR).toBeUndefined();
    expect(bare.skipped[0]).toMatchObject({ territory: 'AR', reason: 'CURRENCY_MISMATCH', detail: expect.stringMatching(/"currency": "USD"/) });
    const explicit = specTargets({ product, targets: { type: 'fixed', prices: { AR: { amount: '4.99', currency: 'USD' } } } }, state());
    expect(explicit.targets.AR).toEqual({ currency: 'USD', amount: '4.99' });
  });

  it("skips percentOfCurrent: a percentage of the old currency's price is no price in the new one", () => {
    const result = specTargets({ product, targets: { type: 'percentOfCurrent', percent: '110' } }, state());
    expect(result.targets.AR).toBeUndefined();
    expect(result.targets.US).toBeDefined();
    expect(result.skipped).toEqual([expect.objectContaining({ territory: 'AR', reason: 'CURRENCY_MISMATCH', detail: expect.stringMatching(/billing now in USD/) })]);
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
