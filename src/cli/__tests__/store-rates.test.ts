// Board decision PRI-197: a strategy territory is never skipped for want of an
// exchange rate. Offline first (the spec's exchangeRates, then the built-in
// fallback table), then the store's own conversion read at plan time through
// the read-only adapter; only with none of them is it left for a manual price.
import { describe, it, expect, vi } from 'vitest';
import type { PricingSpecProduct, ProductPriceState, ResolveTarget, StoreExchangeRates } from '@/lib/pricing';
import { planFromSpec } from '../commands/plan';

const product = { platform: 'google', type: 'subscription', productId: 'pro', basePlanId: 'annual' } as const;
// XX is billed in a currency neither the spec nor the fallback table has a rate for
const state: ProductPriceState = {
  product,
  capturedAt: '2030-01-01T00:00:00Z',
  territories: {
    US: { territory: 'US', currency: 'USD', current: { currency: 'USD', amount: '9.99' } },
    GB: { territory: 'GB', currency: 'GBP', current: { currency: 'GBP', amount: '1.00' } },
    XX: { territory: 'XX', currency: 'ZZZ', current: { currency: 'ZZZ', amount: '1.00' } },
  },
};
const spec = (entry: Partial<PricingSpecProduct['targets']> = {}) => ({
  kind: 'pricingkit.spec' as const,
  schemaVersion: 1 as const,
  app: { packageName: 'com.example.app' },
  products: [{ product, targets: { type: 'strategy', strategy: 'direct', base: { territory: 'US', amount: '10' }, rounding: 'none', ...entry } } as PricingSpecProduct],
});

function reader(storeRates: StoreExchangeRates | undefined) {
  return {
    fetchState: async () => structuredClone(state),
    resolvePricePoints: async (_p: unknown, targets: Record<string, ResolveTarget>) => ({
      resolved: Object.fromEntries(Object.entries(targets).map(([t, v]) => [t, { ...v, target: v.amount, deviation: '0', deviationRatio: '0' }])),
      unresolved: {},
    }),
    fetchRegionsVersion: async () => '2025/03',
    fetchStoreExchangeRates: vi.fn(async () => storeRates),
  };
}

const after = (changeSet: { ops: unknown[] }, territory: string) =>
  (changeSet.ops as Array<{ target: { territory: string }; after?: { amount: string } }>).find((op) => op.target.territory === territory)?.after?.amount;

describe('plan: no exchange rate -> the store conversion (PRI-197)', () => {
  it("prices a currency with no spec or fallback rate at Play's conversion, with a warning naming it", async () => {
    const r = reader({ store: 'google-play', regions: { XX: { currency: 'ZZZ', unitsPerUsd: 7 } } });
    const { changeSet } = await planFromSpec(spec(), r as never, '2030-01-01T00:00:00Z');
    expect(r.fetchStoreExchangeRates).toHaveBeenCalledTimes(1);
    expect(after(changeSet, 'XX')).toBe('70');
    expect((changeSet.skipped ?? []).filter((s) => s.territory === 'XX')).toEqual([]);
    expect(changeSet.warnings).toContainEqual({
      opId: expect.any(String),
      message: expect.stringContaining(
        "XX: no exchange rate for ZZZ in PricingKit's built-in fallback rates (2026-02-01); used Google Play's own price conversion (1 USD = 7 ZZZ)"
      ),
    });
    // GB had a fallback rate: offline first, no store rate for it
    expect((changeSet.warnings ?? []).some((w) => w.message.includes('GBP'))).toBe(false);
  });

  it('a spec rate table missing a currency falls back to the built-in table first, and says so', async () => {
    const r = reader({ store: 'google-play', regions: { XX: { currency: 'ZZZ', unitsPerUsd: 7 } } });
    const { changeSet } = await planFromSpec(spec({ exchangeRates: { ZZZ: '5' } } as never), r as never, '2030-01-01T00:00:00Z');
    expect(after(changeSet, 'XX')).toBe('50');
    expect(r.fetchStoreExchangeRates).not.toHaveBeenCalled();
    expect((changeSet.warnings ?? []).map((w) => w.message)).toContainEqual(
      expect.stringMatching(/GB: no exchange rate for GBP in the spec's exchangeRates; used PricingKit's built-in fallback rate \(2026-02-01\)/)
    );
  });

  it('nothing read from the store when every currency has an offline rate', async () => {
    const r = reader(undefined);
    const { changeSet } = await planFromSpec(spec({ territories: ['US', 'GB'] } as never), r as never, '2030-01-01T00:00:00Z');
    expect(r.fetchStoreExchangeRates).not.toHaveBeenCalled();
    expect(after(changeSet, 'GB')).toBeDefined();
  });

  it('with no store rate either, the territory is left for a manual price (no op, never 1.0)', async () => {
    const r = reader({ store: 'google-play', regions: {} });
    const { changeSet } = await planFromSpec(spec(), r as never, '2030-01-01T00:00:00Z');
    expect(after(changeSet, 'XX')).toBeUndefined();
    expect(changeSet.skipped).toContainEqual(
      expect.objectContaining({ territory: 'XX', detail: expect.stringMatching(/^No exchange rate for ZZZ in .*Google Play's own price conversion.*: set this price by hand$/) })
    );
  });
});
