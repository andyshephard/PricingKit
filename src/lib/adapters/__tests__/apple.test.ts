import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AppleConnectCredentials } from '@/lib/apple-connect/types';
import { appleKeyConnection } from '@/lib/key-token-source';

const appleApiRequest = vi.fn();
vi.mock('@/lib/apple-connect/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/apple-connect/client')>();
  return {
    ...actual,
    appleApiRequest: (...args: unknown[]) => appleApiRequest(...args),
    getAppIdForBundleId: vi.fn(async () => {
      throw new Error('not expected');
    }),
  };
});

import { AppleAdapter } from '../apple';
import { FakeAppleServer, SUB_ID } from './fake-apple';
import {
  basePriceOps,
  applyChangeSet,
  buildChangeSet,
  buildUndoChangeSet,
  currencyChanges,
  parseChangeSet,
  serializeChangeSet,
  type ProductPriceState,
  type ProductRef,
} from '@/lib/pricing';
import { RequestBudget } from '@/lib/utils/request-budget';
import { getCurrencyForTerritory } from '@/lib/apple-connect/territories';

const credentials: AppleConnectCredentials = {
  privateKey: 'unused',
  keyId: 'TESTKEY123',
  issuerId: '00000000-0000-0000-0000-000000000000',
  bundleId: 'com.example.app',
};
const connection = appleKeyConnection(credentials);
const product: ProductRef = { platform: 'apple', type: 'subscription', id: SUB_ID, productId: 'com.example.app.pro.annual' };
const app = { bundleId: 'com.example.app' };

let server: FakeAppleServer;
beforeEach(() => {
  server = new FakeAppleServer();
  server.seed('US', '29.99');
  server.seed('GB', '24.99');
  server.seed('DE', '27.99');
  server.seed('DE', '29.99', '2099-06-01');
  appleApiRequest.mockReset();
  appleApiRequest.mockImplementation(server.handle);
});

/** Prices only: drop capture time and Apple's internal price IDs */
function prices(state: ProductPriceState) {
  return Object.fromEntries(
    Object.entries(state.territories).map(([k, t]) => [k, { current: t.current, scheduled: t.scheduled ?? null }])
  );
}

describe('AppleAdapter.fetchState', () => {
  it('reads current and scheduled prices by alpha-2 territory, as decimals', async () => {
    const state = await new AppleAdapter(connection).fetchState(product);
    expect(state.territories.GB.current).toMatchObject({ currency: 'GBP', amount: '24.99', pricePointId: server.point('GB', '24.99') });
    expect(state.territories.DE.scheduled).toMatchObject({ currency: 'EUR', amount: '29.99', startDate: '2099-06-01' });
    expect(state.territories.DE.refs?.scheduledPriceId).toBeTruthy();
    expect(state.territories.US.scheduled).toBeUndefined();
  });

  it('refuses in-app purchases for now', async () => {
    await expect(new AppleAdapter(connection).fetchState({ platform: 'apple', type: 'inapp', id: '1' })).rejects.toMatchObject({
      code: 'UNSUPPORTED_OPERATION',
    });
  });
});

describe("AppleAdapter: a territory's currency comes from the store's live data (BGR BGN -> EUR)", () => {
  it('reads and prices Bulgaria in EUR, the live currency, not the built-in table', async () => {
    expect(getCurrencyForTerritory('BG')).toBe('BGN'); // the built-in table is a fallback only
    server.seed('BG', '9.99');
    const adapter = new AppleAdapter(connection);
    const state = await adapter.fetchState(product);
    expect(state.territories.BG).toMatchObject({ currency: 'EUR', current: { currency: 'EUR', amount: '9.99' } });
    expect(currencyChanges(state)).toEqual([]);
    const resolved = await adapter.resolvePricePoints(product, { BG: { currency: 'EUR', amount: '10.99' } });
    expect(resolved.resolved.BG).toMatchObject({ currency: 'EUR', amount: '10.99', pricePointId: server.point('BG', '10.99') });
    const stale = await adapter.resolvePricePoints(product, { BG: { currency: 'BGN', amount: '21.99' } });
    expect(stale.unresolved.BG).toMatch(/BG is priced in EUR, target is BGN/);
  });
});

describe('AppleAdapter.fetchState when the store is ambiguous', () => {
  it('reports two future prices in a territory instead of picking one', async () => {
    server.seed('DE', '31.99', '2099-09-01');
    const state = await new AppleAdapter(connection).fetchState(product);
    expect(state.territories.DE.scheduled).toBeUndefined();
    expect(state.territories.DE.problems?.scheduled).toMatch(/2 future prices/);
    expect(state.territories.DE.current?.amount).toBe('27.99');
    expect(state.warnings?.some((w) => w.startsWith('DE scheduled'))).toBe(true);
  });

  it('skips a price without its price point relationship instead of guessing', async () => {
    const gb = server.prices.find((p) => p.alpha2 === 'GB')!;
    server.dropPointRelationship.add(gb.id);
    const adapter = new AppleAdapter(connection);
    const state = await adapter.fetchState(product);
    expect(state.territories.GB.current).toBeNull();
    expect(state.territories.GB.problems?.current).toMatch(/has no price point/);
    expect(state.territories.GB.currency).toBe('GBP'); // from Apple, never a USD default
  });
});

describe('AppleAdapter.resolvePricePoints', () => {
  it("snaps each territory to its own live price points, reading several ladders per request", async () => {
    const adapter = new AppleAdapter(connection);
    const result = await adapter.resolvePricePoints(product, {
      US: { currency: 'USD', amount: '26.10' },
      GB: { currency: 'GBP', amount: '26.10' },
      DE: { currency: 'EUR', amount: '30.80' },
    });
    expect(result.resolved.US).toMatchObject({ amount: '24.99', pricePointId: server.point('US', '24.99'), target: '26.1', deviation: '-1.11' });
    expect(result.resolved.GB).toMatchObject({ amount: '26.99', deviationRatio: '0.0341' });
    expect(result.resolved.DE).toMatchObject({ amount: '29.99' }); // 0.81 below beats 1.19 above
    const ladderCalls = server.calls.filter((c) => c.endpoint.endsWith('/pricePoints'));
    expect(ladderCalls).toHaveLength(1);
    expect(ladderCalls[0].options.queryParams).toMatchObject({
      'filter[territory]': 'USA,GBR,DEU',
      include: 'territory',
      limit: '8000',
    });
  });

  it('proceeds targets snap on each price point\'s proceeds and report the customer price', async () => {
    // The fake's proceeds are 70% of the customer price: 24.99 -> 17.49, 29.99 -> 20.99
    const result = await new AppleAdapter(connection).resolvePricePoints(product, { US: { currency: 'USD', amount: '17.5' } }, { measure: 'proceeds' });
    expect(result.resolved.US).toMatchObject({ amount: '24.99', proceeds: '17.49', measure: 'proceeds', target: '17.5', deviation: '-0.01', pricePointId: server.point('US', '24.99') });
    const ceil = await new AppleAdapter(connection).resolvePricePoints(product, { US: { currency: 'USD', amount: '17.5' } }, { measure: 'proceeds', mode: 'ceil' });
    expect(Number(ceil.resolved.US.proceeds)).toBeGreaterThanOrEqual(17.5);
  });

  it('supports floor and reports what it cannot resolve', async () => {
    const result = await new AppleAdapter(connection).resolvePricePoints(
      product,
      { US: { currency: 'USD', amount: '26.10' }, GB: { currency: 'EUR', amount: '20' }, XX: { currency: 'USD', amount: '1' } },
      { mode: 'floor' }
    );
    expect(result.resolved.US.amount).toBe('24.99');
    expect(result.unresolved.GB).toMatch(/priced in GBP/);
    expect(result.unresolved.XX).toMatch(/Unknown Apple territory/);
  });

  it('uses the nearest point with a warning when floor/ceil has no point on that side, never skipping the territory', async () => {
    const adapter = new AppleAdapter(connection);
    const floor = await adapter.resolvePricePoints(product, { US: { currency: 'USD', amount: '10' }, GB: { currency: 'GBP', amount: '26.10' } }, { mode: 'floor' });
    expect(floor.unresolved).toEqual({});
    expect(floor.resolved.US).toMatchObject({ amount: '19.99', pricePointId: server.point('US', '19.99'), target: '10', deviation: '9.99' });
    expect(floor.resolved.US.warning).toBe('No price point at or below the target 10 USD; used the nearest one, 19.99 (9.99 from the target, ratio 0.999)');
    expect(floor.resolved.GB.warning).toBeUndefined();

    const ceil = await adapter.resolvePricePoints(product, { US: { currency: 'USD', amount: '50' } }, { mode: 'ceil' });
    expect(ceil.unresolved).toEqual({});
    expect(ceil.resolved.US).toMatchObject({ amount: '34.99', deviation: '-15.01' });
    expect(ceil.resolved.US.warning).toMatch(/^No price point at or above the target 50 USD; used the nearest one, 34\.99/);

    // Proceeds: the warning names proceeds (the fake's are 70% of the price: 34.99 -> 24.49)
    const proceeds = await adapter.resolvePricePoints(product, { US: { currency: 'USD', amount: '30' } }, { mode: 'ceil', measure: 'proceeds' });
    expect(proceeds.resolved.US).toMatchObject({ amount: '34.99', measure: 'proceeds' });
    expect(proceeds.resolved.US.warning).toMatch(/^No price point with proceeds at or above the target 30 USD; used the nearest one, 34\.99 \(proceeds 24\.49/);
  });
});

async function plan(targets: Record<string, { currency: string; amount: string; startDate?: string }>) {
  const adapter = new AppleAdapter(connection);
  const state = await adapter.fetchState(product);
  const resolved = await adapter.resolvePricePoints(product, targets);
  const snapped = Object.fromEntries(
    Object.entries(resolved.resolved).map(([t, r]) => [t, { ...r, ...(targets[t].startDate ? { startDate: targets[t].startDate } : {}) }])
  );
  return parseChangeSet(serializeChangeSet(buildChangeSet({ app, products: [{ state, targets: snapped }] })));
}

describe('AppleAdapter with the executor', () => {
  it('plans, applies, re-applies with no writes, and undoes back to the original prices', async () => {
    const adapter = new AppleAdapter(connection);
    const original = prices(await adapter.fetchState(product));

    const changeSet = await plan({
      US: { currency: 'USD', amount: '24.99' },
      GB: { currency: 'GBP', amount: '26.99' },
      DE: { currency: 'EUR', amount: '31.99', startDate: '2099-07-01' },
    });
    expect(basePriceOps(changeSet).map((op) => `${op.kind} ${op.target.territory}`)).toEqual(['schedulePrice DE', 'setPrice GB', 'setPrice US']);

    const run = await applyChangeSet(changeSet, { adapter });
    expect(run.status).toBe('completed');
    const applied = prices(await adapter.fetchState(product));
    expect(applied.GB.current?.amount).toBe('26.99');
    expect(applied.DE.scheduled).toMatchObject({ amount: '31.99', startDate: '2099-07-01' });

    const writes = server.writes().length;
    const again = await applyChangeSet(changeSet, { adapter });
    expect(server.writes().length).toBe(writes);
    expect(again.ops.every((r) => r.status === 'skipped')).toBe(true);

    const undo = buildUndoChangeSet(changeSet, run);
    const undone = await applyChangeSet(undo, { adapter });
    expect(undone.status).toBe('completed');
    expect(prices(await adapter.fetchState(product))).toEqual(original);
  });

  it('creates a replacement scheduled price before deleting the old one', async () => {
    const adapter = new AppleAdapter(connection);
    const changeSet = await plan({ DE: { currency: 'EUR', amount: '31.99', startDate: '2099-07-01' } });
    server.calls = [];
    await applyChangeSet(changeSet, { adapter });
    const writes = server.writes();
    expect(writes[0]).toBe('POST /subscriptionPrices');
    expect(writes[1]).toMatch(/^DELETE \/subscriptionPrices\//);
  });

  it('never deletes the old scheduled price when the replacement is refused', async () => {
    const adapter = new AppleAdapter(connection);
    const changeSet = await plan({ DE: { currency: 'EUR', amount: '31.99', startDate: '2099-07-01' } });
    server.failCreate.set('DEU', 409);
    server.calls = [];
    const run = await applyChangeSet(changeSet, { adapter });
    expect(run.ops[0]).toMatchObject({ status: 'failed', error: { status: 409 } });
    expect(server.writes()).toEqual(['POST /subscriptionPrices']);
    const state = await adapter.fetchState(product);
    expect(state.territories.DE.scheduled).toMatchObject({ amount: '29.99', startDate: '2099-06-01' });
  });

  it('charges every request to the run budget and stops when it is spent', async () => {
    const budget = new RequestBudget({ limit: 6 });
    const adapter = new AppleAdapter({ ...connection, budget });
    const changeSet = await plan({ US: { currency: 'USD', amount: '24.99' }, GB: { currency: 'GBP', amount: '26.99' }, DE: { currency: 'EUR', amount: '19.99' } });
    server.calls = [];
    const run = await applyChangeSet(changeSet, { adapter, budget, concurrency: 1 });
    expect(server.calls.every((c) => c.options.budget === budget)).toBe(true);
    expect(budget.used).toBe(6); // 3 app checks (app, its groups, the subscription's group) + 1 state read + 2 creates
    expect(run.stoppedReason).toBe('BUDGET_EXCEEDED');
    expect(run.ops.map((r) => r.status)).toEqual(['ok', 'ok', 'pending']);
  });

  it('does not start a create-then-delete replacement with only one request left', async () => {
    const budget = new RequestBudget({ limit: 5 }); // 3 app checks + state read + 1
    const adapter = new AppleAdapter({ ...connection, budget });
    const changeSet = await plan({ DE: { currency: 'EUR', amount: '31.99', startDate: '2099-07-01' } });
    server.calls = [];
    const run = await applyChangeSet(changeSet, { adapter, budget });
    expect(server.writes()).toEqual([]);
    expect(run.ops[0].status).toBe('pending');
    expect(run.stoppedReason).toBe('BUDGET_EXCEEDED');
  });

  it('stops the run, rather than reporting success, when the budget runs out between create and delete', async () => {
    const budget = new RequestBudget({ limit: 5 }); // 3 app checks + state read + create; the delete is refused
    const adapter = new AppleAdapter({ ...connection, budget });
    const changeSet = await plan({ DE: { currency: 'EUR', amount: '31.99', startDate: '2099-07-01' } });
    server.calls = [];
    const run = await applyChangeSet(changeSet, { adapter }); // executor not told about the budget
    expect(server.writes()).toEqual(['POST /subscriptionPrices']);
    expect(run.ops[0]).toMatchObject({ status: 'failed', error: { code: 'BUDGET_EXCEEDED' } });
    expect(run.ops[0].error?.message).toMatch(/two scheduled prices|Delete one of the two/);
    expect(run.stoppedReason).toBe('BUDGET_EXCEEDED');
  });

  it.each([500, 403])('fails the op, rather than reporting success, when the replaced scheduled price cannot be deleted (%i)', async (status) => {
    const adapter = new AppleAdapter(connection);
    const changeSet = await plan({ DE: { currency: 'EUR', amount: '31.99', startDate: '2099-07-01' } });
    server.failDelete = status;
    server.calls = [];
    const run = await applyChangeSet(changeSet, { adapter });
    expect(server.writes()).toEqual(['POST /subscriptionPrices', expect.stringMatching(/^DELETE \/subscriptionPrices\//)]);
    expect(run.ops[0]).toMatchObject({ status: 'failed', error: { status, retryable: false } });
    expect(run.ops[0].warning).toBeUndefined();
    expect(run.ops[0].error?.message).toMatch(/two scheduled prices|Delete one of the two/);
    // The run log records the price that was created
    expect(run.ops[0].response?.createdPriceId).toEqual(expect.any(String));
    expect(run.status).toBe('incomplete');

    // A resume reports the two future prices and sends nothing
    server.failDelete = undefined;
    server.calls = [];
    const resumed = await applyChangeSet(changeSet, { adapter, run });
    expect(resumed.ops[0]).toMatchObject({ status: 'failed', error: { code: 'STATE_CHANGED' } });
    expect(resumed.ops[0].error?.message).toMatch(/2 future prices/);
    expect(server.writes()).toEqual([]);
  });

  it.each([500, 403, 409])('undo covers the created price after a failed delete (%i)', async (status) => {
    const adapter = new AppleAdapter(connection);
    const changeSet = await plan({ DE: { currency: 'EUR', amount: '31.99', startDate: '2099-07-01' } });
    server.failDelete = status;
    const run = await applyChangeSet(changeSet, { adapter });
    expect(run.ops[0]).toMatchObject({ status: 'failed', attempts: 1, error: { status } });
    const undo = buildUndoChangeSet(changeSet, run);
    // The new scheduled price exists, so undo must not treat the op as refused
    expect(undo.ops).toHaveLength(1);
    expect(undo.ops[0]).toMatchObject({ kind: 'schedulePrice', target: { territory: 'DE' } });
    expect(undo.notReversible).toEqual([{ opId: 'op-0001', reason: expect.stringMatching(/two scheduled prices in DE.*Delete one/) }]);
  });

  it('undo lists the two scheduled prices after a budget refusal of the delete', async () => {
    const budget = new RequestBudget({ limit: 5 });
    const adapter = new AppleAdapter({ ...connection, budget });
    const changeSet = await plan({ DE: { currency: 'EUR', amount: '31.99', startDate: '2099-07-01' } });
    const run = await applyChangeSet(changeSet, { adapter });
    expect(run.ops[0].response).toMatchObject({ createdPriceId: expect.any(String), replacedPriceId: expect.any(String) });
    const undo = buildUndoChangeSet(changeSet, run);
    expect(undo.ops).toHaveLength(1);
    expect(undo.notReversible).toEqual([{ opId: 'op-0001', reason: expect.stringMatching(/two scheduled prices in DE.*Delete one/) }]);
  });

  it('undo keeps a half-done replacement whose create returned no ID', async () => {
    const adapter = new AppleAdapter(connection);
    const changeSet = await plan({ DE: { currency: 'EUR', amount: '31.99', startDate: '2099-07-01' } });
    server.failDelete = 403;
    server.omitCreatedId = true;
    const run = await applyChangeSet(changeSet, { adapter });
    expect(run.ops[0]).toMatchObject({ status: 'failed', attempts: 1, error: { status: 403 } });
    expect(run.ops[0].response).toMatchObject({ createdPriceId: null, replacedPriceId: expect.any(String) });
    const undo = buildUndoChangeSet(changeSet, run);
    expect(undo.ops).toHaveLength(1);
    expect(undo.notReversible?.[0].reason).toMatch(/^The new scheduled price was created but .* two scheduled prices in DE/);
  });

  it('records the created price on a budget refusal of the delete', async () => {
    const budget = new RequestBudget({ limit: 5 });
    const adapter = new AppleAdapter({ ...connection, budget });
    const changeSet = await plan({ DE: { currency: 'EUR', amount: '31.99', startDate: '2099-07-01' } });
    const run = await applyChangeSet(changeSet, { adapter });
    expect(run.ops[0]).toMatchObject({ status: 'failed', error: { code: 'BUDGET_EXCEEDED' } });
    expect(run.ops[0].response?.createdPriceId).toEqual(expect.any(String));
  });

  it('on resume after a create that took effect but errored, reports two scheduled prices and sends nothing', async () => {
    const adapter = new AppleAdapter(connection);
    const changeSet = await plan({ DE: { currency: 'EUR', amount: '31.99', startDate: '2099-07-01' } });
    server.failCreateAfterWrite.set('DEU', 504);
    const first = await applyChangeSet(changeSet, { adapter });
    expect(first.ops[0]).toMatchObject({ status: 'failed', error: { status: 504 } });
    expect(server.writes()).toEqual(['POST /subscriptionPrices']); // no delete after a failed create

    server.calls = [];
    const resumed = await applyChangeSet(changeSet, { adapter, run: first });
    expect(resumed.ops[0]).toMatchObject({ status: 'failed', error: { code: 'STATE_CHANGED' } });
    expect(resumed.ops[0].error?.message).toMatch(/2 future prices/);
    expect(server.writes()).toEqual([]);
  });

  it('refuses a plan against a territory whose price can only be guessed', async () => {
    const adapter = new AppleAdapter(connection);
    const changeSet = await plan({ GB: { currency: 'GBP', amount: '26.99' } });
    const gb = server.prices.find((p) => p.alpha2 === 'GB')!;
    server.dropPointRelationship.add(gb.id);
    server.calls = [];
    const run = await applyChangeSet(changeSet, { adapter });
    expect(run.ops[0]).toMatchObject({ status: 'failed', error: { code: 'STATE_CHANGED' } });
    expect(server.writes()).toEqual([]);
  });

  it('names the scheduled price when Apple refuses an immediate change with 409, deleting nothing', async () => {
    const adapter = new AppleAdapter(connection);
    const changeSet = await plan({ DE: { currency: 'EUR', amount: '19.99' } });
    expect(changeSet.warnings?.[0]).toMatchObject({ opId: 'op-0001', message: expect.stringMatching(/also has a scheduled price \(29\.99 EUR/) });
    server.failCreate.set('DEU', 409);
    server.calls = [];
    const run = await applyChangeSet(changeSet, { adapter });
    expect(run.ops[0].error).toMatchObject({ status: 409 });
    expect(run.ops[0].error?.message).toMatch(/scheduled price already exists for DE: 29\.99 EUR .* from 2099-06-01/);
    expect(server.writes()).toEqual(['POST /subscriptionPrices']);
  });

  it('refuses to delete a scheduled price that no longer matches the plan', async () => {
    const adapter = new AppleAdapter(connection);
    const changeSet = await plan({ DE: { currency: 'EUR', amount: '31.99', startDate: '2099-07-01' } });
    const run = await applyChangeSet(changeSet, { adapter });
    const undo = buildUndoChangeSet(changeSet, run);
    // Someone replaces the scheduled price before the undo runs
    server.prices = server.prices.filter((p) => !p.startDate);
    server.seed('DE', '19.99', '2099-08-01');
    server.calls = [];
    const undone = await applyChangeSet(undo, { adapter });
    expect(undone.ops[0]).toMatchObject({ status: 'failed', error: { code: 'STATE_CHANGED' } });
    expect(server.writes()).toEqual([]);
  });

  it('records the created Apple price ID in the run log', async () => {
    const adapter = new AppleAdapter(connection);
    const changeSet = await plan({ GB: { currency: 'GBP', amount: '26.99' } });
    const run = await applyChangeSet(changeSet, { adapter });
    expect(run.ops[0].response?.createdPriceId).toEqual(expect.any(String));
    expect(appleApiRequest.mock.calls.find((c) => c[2]?.method === 'POST')?.[2].body.data.relationships.territory.data.id).toBe('GBR');
  });
});

describe('AppleAdapter.fetchStoreExchangeRates (PRI-197)', () => {
  it('equalizes the USA point nearest USD 100, not the current (low) one: the same rates as the web dialog', async () => {
    const adapter = new AppleAdapter(connection);
    const state = await adapter.fetchState(product);
    server.calls.length = 0;
    const rates = await adapter.fetchStoreExchangeRates(state);
    // the fake's USA ladder tops out at 34.99 (tier 3), not the current 29.99: GB 29.99, DE 31.99 (proceeds 70%)
    expect(server.calls.map((c) => `${c.method} ${c.endpoint}`)).toEqual([
      `GET /subscriptions/${SUB_ID}/pricePoints`,
      `GET /subscriptionPricePoints/${encodeURIComponent(server.point('US', '34.99'))}/equalizations`,
    ]);
    expect(rates?.store).toBe('app-store');
    expect(rates?.regions.US).toEqual({ currency: 'USD', unitsPerUsd: 1 });
    expect(rates?.regions.GB.currency).toBe('GBP');
    expect(rates?.regions.GB.unitsPerUsd).toBeCloseTo(20.99 / 24.49, 6);
    expect(rates?.regions.DE.unitsPerUsd).toBeCloseTo(22.39 / 24.49, 6);
  });

  it('none for an in-app purchase (nothing read)', async () => {
    const adapter = new AppleAdapter(connection);
    const state = await adapter.fetchState(product);
    server.calls.length = 0;
    expect(await adapter.fetchStoreExchangeRates({ ...state, product: { platform: 'apple', type: 'inapp', id: '1' } })).toBeUndefined();
    expect(server.calls).toEqual([]);
  });
});
