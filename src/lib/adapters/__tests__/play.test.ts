import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/google-play/client', () => ({ googlePlayFetch: vi.fn() }));

import { googlePlayFetch } from '@/lib/google-play/client';
import { PlayAdapter } from '../play';
import { HeaderTokenSource } from '@/lib/token-source';
import {
  basePriceOps,
  applyChangeSet,
  buildChangeSet,
  buildUndoChangeSet,
  currencyChanges,
  describeCurrencyChange,
  type ProductRef,
} from '@/lib/pricing';
import { RequestBudget } from '@/lib/utils/request-budget';

const fetchMock = vi.mocked(googlePlayFetch);
const tokens = new HeaderTokenSource('google', 'test-access-token', 'test@example.iam.gserviceaccount.com');
const PKG = 'com.example.app';
const plan: ProductRef = { platform: 'google', type: 'subscription', productId: 'pro', basePlanId: 'annual' };
const coins: ProductRef = { platform: 'google', type: 'inapp', productId: 'coins' };
const app = { packageName: PKG };

type Region = { regionCode: string; price: { currencyCode: string; units: string; nanos?: number }; newSubscriberAvailability?: boolean };

// Invented tax rates and FX, only for the convertRegionPrices fake
const REGIONS: Record<string, { currency: string; tax: number; perUsd: number }> = {
  US: { currency: 'USD', tax: 0, perUsd: 1 },
  GB: { currency: 'GBP', tax: 0.2, perUsd: 0.8 },
  JP: { currency: 'JPY', tax: 0.1, perUsd: 150 },
  // Play bills Argentina in USD now (it was ARS before regions version 2025/03)
  AR: { currency: 'USD', tax: 0.21, perUsd: 1 },
};

function money(currency: string, amount: number) {
  const units = Math.floor(amount);
  const nanos = Math.round((amount - units) * 100) * 10_000_000;
  return { currencyCode: currency, units: String(units), ...(nanos ? { nanos } : {}) };
}

let subscription: { productId: string; regionsVersion: { version: string }; basePlans: Array<{ basePlanId: string; regionalConfigs: Region[] }> };
let product: { productId: string; purchaseOptions: Array<{ purchaseOptionId: string; regionalPricingAndAvailabilityConfigs: Array<Record<string, unknown>> }> };
const calls: Array<{ method: string; path: string; budget?: unknown; body?: unknown }> = [];

beforeEach(() => {
  calls.length = 0;
  subscription = {
    productId: 'pro',
    regionsVersion: { version: '2025/03' },
    basePlans: [
      {
        basePlanId: 'annual',
        regionalConfigs: [
          { regionCode: 'US', price: { currencyCode: 'USD', units: '29', nanos: 990000000 }, newSubscriberAvailability: true },
          { regionCode: 'GB', price: { currencyCode: 'GBP', units: '24', nanos: 990000000 }, newSubscriberAvailability: false },
          { regionCode: 'JP', price: { currencyCode: 'JPY', units: '3900' }, newSubscriberAvailability: true },
        ],
      },
      { basePlanId: 'monthly', regionalConfigs: [{ regionCode: 'US', price: { currencyCode: 'USD', units: '2', nanos: 990000000 } }] },
    ],
  };
  product = {
    productId: 'coins',
    purchaseOptions: [
      { purchaseOptionId: 'default', regionalPricingAndAvailabilityConfigs: [{ regionCode: 'GB', price: { currencyCode: 'GBP', units: '1', nanos: 490000000 }, availability: 'AVAILABLE' }] },
    ],
  };
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (_c, path, options) => {
    const method = options?.method ?? 'GET';
    calls.push({ method, path, budget: options?.budget, body: options?.body });
    (options?.budget as RequestBudget | undefined)?.consume('google');
    if (path.endsWith('/pricing:convertRegionPrices')) {
      const input = (options!.body as { price: { currencyCode: string; units: string; nanos?: number } }).price;
      const amount = Number(input.units) + (input.nanos ?? 0) / 1e9;
      const usd = amount / REGIONS[Object.keys(REGIONS).find((r) => REGIONS[r].currency === input.currencyCode)!].perUsd;
      const converted: Record<string, unknown> = {};
      for (const [region, r] of Object.entries(REGIONS)) {
        const net = usd * r.perUsd;
        // "Pretty" rounding: .99 endings, whole tens for JPY
        const gross = r.currency === 'JPY' ? Math.round((net * (1 + r.tax)) / 10) * 10 : Math.ceil(net * (1 + r.tax)) - 0.01;
        converted[region] = { regionCode: region, price: money(r.currency, gross), taxAmount: money(r.currency, gross - gross / (1 + r.tax)) };
      }
      return { convertedRegionPrices: converted, regionVersion: { version: '2025/03' } } as never;
    }
    if (path.endsWith('/subscriptions/pro')) {
      if (method === 'PATCH') {
        subscription = structuredClone({ ...subscription, ...(options!.body as object) }) as typeof subscription;
        return subscription as never;
      }
      return structuredClone(subscription) as never;
    }
    if (path.endsWith('/oneTimeProducts/coins') || path.endsWith('/onetimeproducts/coins')) {
      if (method === 'PATCH') {
        product = structuredClone(options!.body) as typeof product;
        return product as never;
      }
      return structuredClone(product) as never;
    }
    throw new Error(`unexpected ${method} ${path}`);
  });
});

const adapter = (budget?: RequestBudget) => new PlayAdapter({ tokens, packageName: PKG, budget });

describe('PlayAdapter', () => {
  it('reads base plan and one-time product prices as decimals', async () => {
    const state = await adapter().fetchState(plan);
    expect(state.territories.GB).toEqual({
      territory: 'GB',
      currency: 'GBP',
      current: { currency: 'GBP', amount: '24.99' },
      availability: 'NO_NEW_SUBSCRIBERS',
    });
    expect((await adapter().fetchState(coins)).territories.GB.current).toEqual({ currency: 'GBP', amount: '1.49' });
  });

  it('snaps targets with convertRegionPrices: one probe plus one call per distinct target', async () => {
    const result = await adapter().resolvePricePoints(plan, {
      US: { currency: 'USD', amount: '25.40' },
      GB: { currency: 'GBP', amount: '21.10' },
      JP: { currency: 'JPY', amount: '3333' },
    });
    expect(calls.filter((c) => c.path.endsWith('convertRegionPrices'))).toHaveLength(4);
    // US has no tax: the input is the target itself, rounded by Play's pattern
    expect(result.resolved.US).toMatchObject({ currency: 'USD', amount: '25.99', target: '25.4' });
    // GB: target converted to tax-exclusive first, so the answer lands near the target, not 20% above it
    expect(Number(result.resolved.GB.amount)).toBeGreaterThan(20);
    expect(Number(result.resolved.GB.amount)).toBeLessThan(23);
    expect(result.resolved.JP.amount).toBe('3330');
    expect(result.resolved.JP.deviation).toBe('-3');
    expect(result.unresolved).toEqual({});
  });

  it('reports Play\'s tax and estimated proceeds with every snapped price', async () => {
    const result = await adapter().resolvePricePoints(plan, { GB: { currency: 'GBP', amount: '21.10' } });
    const gb = result.resolved.GB;
    expect(gb.proceedsEstimated).toBe(true);
    expect(Number(gb.tax)).toBeGreaterThan(0);
    // (price - tax) x (1 - 15%), to the penny
    expect(gb.proceeds).toBe(((Number(gb.amount) - Number(gb.tax)) * 0.85).toFixed(2));
    expect(gb.measure).toBeUndefined();
  });

  it('proceeds targets: target / (1 - commission) goes to Play as the tax-exclusive price, no probe', async () => {
    const result = await adapter().resolvePricePoints(plan, { GB: { currency: 'GBP', amount: '15' }, US: { currency: 'USD', amount: '17' } }, { measure: 'proceeds', commission: '0.15' });
    const converts = calls.filter((c) => c.path.endsWith('convertRegionPrices'));
    expect(converts).toHaveLength(2);
    // 15 / 0.85 = 17.65 GBP; 17 / 0.85 = 20 USD
    expect(converts.map((c) => (c.body as { price: unknown }).price)).toEqual([
      { currencyCode: 'GBP', units: '17', nanos: 650000000 },
      { currencyCode: 'USD', units: '20' },
    ]);
    for (const territory of ['GB', 'US']) {
      const r = result.resolved[territory];
      expect(r).toMatchObject({ measure: 'proceeds', proceedsEstimated: true });
      expect(r.deviation).toBe((Number(r.proceeds) - Number(r.target)).toFixed(2).replace(/\.?0+$/, '') || '0');
    }
    // 30% commission asks for a higher price
    calls.length = 0;
    const higher = await adapter().resolvePricePoints(plan, { US: { currency: 'USD', amount: '17' } }, { measure: 'proceeds', commission: '0.3' });
    expect(Number(higher.resolved.US.amount)).toBeGreaterThan(Number(result.resolved.US.amount));
    await expect(adapter().resolvePricePoints(plan, { US: { currency: 'USD', amount: '17' } }, { commission: '1' })).rejects.toThrow(/Invalid commission/);
  });

  it('writes every region of one product in a single PATCH and leaves the rest as fetched', async () => {
    const state = await adapter().fetchState(plan);
    const changeSet = buildChangeSet({
      app,
      products: [{ state, targets: { US: { currency: 'USD', amount: '24.99' }, GB: { currency: 'GBP', amount: '19.99' } } }],
    });
    calls.length = 0;
    const run = await applyChangeSet(changeSet, { adapter: adapter() });
    expect(run.status).toBe('completed');
    const patches = calls.filter((c) => c.method === 'PATCH');
    expect(patches).toHaveLength(1);
    const annual = subscription.basePlans.find((bp) => bp.basePlanId === 'annual')!;
    expect(annual.regionalConfigs).toEqual([
      { regionCode: 'US', price: { currencyCode: 'USD', units: '24', nanos: 990000000 }, newSubscriberAvailability: true },
      { regionCode: 'GB', price: { currencyCode: 'GBP', units: '19', nanos: 990000000 }, newSubscriberAvailability: false },
      { regionCode: 'JP', price: { currencyCode: 'JPY', units: '3900' }, newSubscriberAvailability: true },
    ]);
    expect(subscription.basePlans.find((bp) => bp.basePlanId === 'monthly')!.regionalConfigs).toHaveLength(1);
  });

  it('is idempotent and undoable, including a region it added', async () => {
    const before = structuredClone(subscription);
    const state = await adapter().fetchState(plan);
    const changeSet = buildChangeSet({
      app,
      products: [
        {
          state,
          targets: { JP: { currency: 'JPY', amount: '3500' }, FR: { currency: 'EUR', amount: '27.99' } },
          options: { allowNewTerritories: true },
        },
      ],
    });
    const run = await applyChangeSet(changeSet, { adapter: adapter() });
    expect(run.status).toBe('completed');
    expect(subscription.basePlans[0].regionalConfigs.map((c) => c.regionCode)).toEqual(['US', 'GB', 'JP', 'FR']);

    const patchesAfterFirst = calls.filter((c) => c.method === 'PATCH').length;
    const again = await applyChangeSet(changeSet, { adapter: adapter() });
    expect(again.ops.every((r) => r.status === 'skipped')).toBe(true);
    expect(calls.filter((c) => c.method === 'PATCH').length).toBe(patchesAfterFirst);

    const undo = buildUndoChangeSet(changeSet, run);
    expect(basePriceOps(undo).map((op) => `${op.kind} ${op.target.territory}`)).toEqual(['setPrice JP', 'removePrice FR']);
    const undone = await applyChangeSet(undo, { adapter: adapter() });
    expect(undone.status).toBe('completed');
    expect(subscription.basePlans).toEqual(before.basePlans);
  });

  it('applies one-time product prices', async () => {
    const state = await adapter().fetchState(coins);
    const changeSet = buildChangeSet({ app, products: [{ state, targets: { GB: { currency: 'GBP', amount: '0.99' } } }] });
    await applyChangeSet(changeSet, { adapter: adapter() });
    expect(product.purchaseOptions[0].regionalPricingAndAvailabilityConfigs[0]).toEqual({
      regionCode: 'GB',
      price: { currencyCode: 'GBP', units: '0', nanos: 990000000 },
      availability: 'AVAILABLE',
    });
  });

  describe('a price changed in Play Console after the executor read it', () => {
    // onUpdate runs before each write (attempt recorded): change the store there
    const changeOnAttempt = (change: () => void) => {
      let done = false;
      return (run: { ops: Array<{ attempts?: number }> }) => {
        if (!done && run.ops.some((r) => (r.attempts ?? 0) > 0)) {
          done = true;
          change();
        }
      };
    };
    const regionConfig = (code: string) => subscription.basePlans[0].regionalConfigs.find((c) => c.regionCode === code);

    it('base plan: no PATCH, the batch fails PRICE_CHANGED and the new price stays', async () => {
      const state = await adapter().fetchState(plan);
      const changeSet = buildChangeSet({
        app,
        products: [{ state, targets: { US: { currency: 'USD', amount: '24.99' }, GB: { currency: 'GBP', amount: '19.99' } } }],
      });
      calls.length = 0;
      const run = await applyChangeSet(changeSet, {
        adapter: adapter(),
        onUpdate: changeOnAttempt(() => {
          regionConfig('GB')!.price = { currencyCode: 'GBP', units: '26', nanos: 990000000 };
        }),
      });
      expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(0);
      expect(run.ops.map((r) => r.status)).toEqual(['failed', 'failed']);
      expect(run.ops.every((r) => (r.error as { code?: string } | undefined)?.code === 'PRICE_CHANGED')).toBe(true);
      expect(regionConfig('GB')!.price).toEqual({ currencyCode: 'GBP', units: '26', nanos: 990000000 });
      expect(regionConfig('US')!.price).toEqual({ currencyCode: 'USD', units: '29', nanos: 990000000 });
    });

    it('base plan: a region the plan adds that someone priced meanwhile is not overwritten', async () => {
      const state = await adapter().fetchState(plan);
      const changeSet = buildChangeSet({
        app,
        products: [{ state, targets: { FR: { currency: 'EUR', amount: '27.99' } }, options: { allowNewTerritories: true } }],
      });
      calls.length = 0;
      const run = await applyChangeSet(changeSet, {
        adapter: adapter(),
        onUpdate: changeOnAttempt(() => {
          subscription.basePlans[0].regionalConfigs.push({ regionCode: 'FR', price: { currencyCode: 'EUR', units: '30' } });
        }),
      });
      expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(0);
      expect(run.ops[0].status).toBe('failed');
      expect(regionConfig('FR')!.price).toEqual({ currencyCode: 'EUR', units: '30' });
    });

    it('base plan: removePrice does not remove a price that changed', async () => {
      const state = await adapter().fetchState(plan);
      const changeSet = buildChangeSet({
        app,
        products: [{ state, targets: { FR: { currency: 'EUR', amount: '27.99' } }, options: { allowNewTerritories: true } }],
      });
      const run = await applyChangeSet(changeSet, { adapter: adapter() });
      const undo = buildUndoChangeSet(changeSet, run);
      expect(basePriceOps(undo).map((op) => op.kind)).toEqual(['removePrice']);
      calls.length = 0;
      const undone = await applyChangeSet(undo, {
        adapter: adapter(),
        onUpdate: changeOnAttempt(() => {
          regionConfig('FR')!.price = { currencyCode: 'EUR', units: '31' };
        }),
      });
      expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(0);
      expect(undone.ops[0].status).toBe('failed');
      expect((undone.ops[0].error as { code?: string }).code).toBe('PRICE_CHANGED');
      expect(regionConfig('FR')!.price).toEqual({ currencyCode: 'EUR', units: '31' });
    });

    it('base plan: a region whose stored currency changed since planning fails PRICE_CHANGED, not converted and written', async () => {
      const state = await adapter().fetchState(plan);
      const changeSet = buildChangeSet({ app, products: [{ state, targets: { GB: { currency: 'GBP', amount: '19.99' } } }] });
      calls.length = 0;
      const run = await applyChangeSet(changeSet, {
        adapter: adapter(),
        onUpdate: changeOnAttempt(() => {
          regionConfig('GB')!.price = { currencyCode: 'EUR', units: '28', nanos: 990000000 };
        }),
      });
      expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(0);
      expect(run.ops[0].status).toBe('failed');
      expect((run.ops[0].error as { code?: string }).code).toBe('PRICE_CHANGED');
      expect(regionConfig('GB')!.price).toEqual({ currencyCode: 'EUR', units: '28', nanos: 990000000 });
    });

    it('one-time product: no PATCH and a failed op', async () => {
      const state = await adapter().fetchState(coins);
      const changeSet = buildChangeSet({ app, products: [{ state, targets: { GB: { currency: 'GBP', amount: '0.99' } } }] });
      calls.length = 0;
      const run = await applyChangeSet(changeSet, {
        adapter: adapter(),
        onUpdate: changeOnAttempt(() => {
          product.purchaseOptions[0].regionalPricingAndAvailabilityConfigs[0].price = { currencyCode: 'GBP', units: '2', nanos: 490000000 };
        }),
      });
      expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(0);
      expect(run.ops[0].status).toBe('failed');
      expect((run.ops[0].error as { code?: string }).code).toBe('PRICE_CHANGED');
    });

    it('one-time product: removePrice does not remove a price that changed', async () => {
      const state = await adapter().fetchState(coins);
      const changeSet = buildChangeSet({
        app,
        products: [{ state, targets: { FR: { currency: 'EUR', amount: '1.99' } }, options: { allowNewTerritories: true } }],
      });
      const run = await applyChangeSet(changeSet, { adapter: adapter() });
      expect(run.status).toBe('completed');
      const undo = buildUndoChangeSet(changeSet, run);
      calls.length = 0;
      const undone = await applyChangeSet(undo, {
        adapter: adapter(),
        onUpdate: changeOnAttempt(() => {
          product.purchaseOptions[0].regionalPricingAndAvailabilityConfigs[1].price = { currencyCode: 'EUR', units: '3' };
        }),
      });
      expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(0);
      expect(undone.ops[0].status).toBe('failed');
      expect(product.purchaseOptions[0].regionalPricingAndAvailabilityConfigs).toHaveLength(2);
    });
  });

  it('charges reads, conversions and writes to the budget', async () => {
    const budget = new RequestBudget({ limit: 100 });
    const a = adapter(budget);
    await a.resolvePricePoints(plan, { US: { currency: 'USD', amount: '20' } });
    const state = await a.fetchState(plan);
    await applyChangeSet(buildChangeSet({ app, products: [{ state, targets: { US: { currency: 'USD', amount: '19.99' } } }] }), { adapter: a, budget });
    expect(calls.length).toBeGreaterThan(3);
    expect(calls.every((c) => c.budget === budget)).toBe(true);
    expect(budget.used).toBe(calls.length);
  });

  describe('a region whose billing currency changed (AR ARS -> USD)', () => {
    beforeEach(() => {
      subscription.basePlans[0].regionalConfigs.push({ regionCode: 'AR', price: { currencyCode: 'ARS', units: '9999' }, newSubscriberAvailability: true });
    });

    it("reports Play's live currency next to the stored price", async () => {
      const state = await adapter().fetchState(plan);
      expect(state.territories.AR).toMatchObject({ currency: 'USD', current: { currency: 'ARS', amount: '9999' } });
      expect(currencyChanges(state).map(describeCurrencyChange)).toEqual(['AR: billing now in USD (was ARS 9999)']);
    });

    it('plans a USD price for AR with a warning, and applies it on confirm', async () => {
      const a = adapter();
      const state = await a.fetchState(plan);
      const changeSet = buildChangeSet({ app, products: [{ state, targets: { AR: { currency: 'USD', amount: '4.99' }, US: { currency: 'USD', amount: '19.99' } } }] });
      const arOp = basePriceOps(changeSet).find((o) => o.target.territory === 'AR')!;
      expect(arOp.before).toEqual({ currency: 'ARS', amount: '9999' });
      expect(arOp.after).toEqual({ currency: 'USD', amount: '4.99' });
      expect(changeSet.warnings?.find((w) => w.opId === arOp.id)?.message).toMatch(/AR: billing now in USD \(was ARS 9999\)/);
      const run = await applyChangeSet(changeSet, { adapter: a });
      expect(run.status).toBe('completed');
      const ar = subscription.basePlans[0].regionalConfigs.find((c) => c.regionCode === 'AR')!;
      expect(ar.price).toEqual({ currencyCode: 'USD', units: '4', nanos: 990000000 });
    });

    it('refuses an edit of another region alone, naming AR, without sending a PATCH', async () => {
      const a = adapter();
      const state = await a.fetchState(plan);
      const run = await applyChangeSet(buildChangeSet({ app, products: [{ state, targets: { US: { currency: 'USD', amount: '19.99' } } }] }), { adapter: a });
      expect(run.status).not.toBe('completed');
      expect(JSON.stringify(run.ops)).toMatch(/REGION_CURRENCY_CHANGED/);
      expect(JSON.stringify(run.ops)).toMatch(/AR: billing now in USD/);
      expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
    });
  });
});
