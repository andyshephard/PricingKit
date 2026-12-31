// AppleAdapter in-app purchase offer codes against a stateful fake of the App
// Store Connect endpoints (appleApiRequest is mocked): strict reading, the
// app ownership check, create / re-apply / resume / undo, lifecycle, and
// request bodies against the OpenAPI 4.6.1 excerpt.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const appleApiRequest = vi.fn();
vi.mock('@/lib/apple-connect/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/apple-connect/client')>();
  return {
    ...actual,
    appleApiRequest: (...args: unknown[]) => appleApiRequest(...args),
    getAppIdForBundleId: vi.fn(async () => 'app-1'),
  };
});

const inAppPurchaseStoreRates = vi.fn();
vi.mock('@/lib/apple-connect/store-rates', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/apple-connect/store-rates')>();
  return { ...actual, inAppPurchaseStoreRates: (...args: unknown[]) => inAppPurchaseStoreRates(...args) };
});

import { AppleAdapter } from '../apple';
import { FakeIapOfferCodes, IAP_ID, IAP_SKU, iapPointId } from './fake-apple-iap-offer-codes';
import { iapOfferCodeActiveBody, iapOfferCodeCreateBody } from '@/lib/apple-connect/iap-offer-codes';
import { validate, type Schema } from '@/lib/apple-connect/__tests__/fixtures/spec-validate';
import { appleKeyConnection } from '@/lib/key-token-source';
import {
  applyChangeSet,
  buildUndoChangeSet,
  CHANGESET_KIND,
  CHANGESET_SCHEMA_VERSION,
  changeSetHash,
  computeInAppOfferIdempotencyKey,
  parseChangeSet,
  parseOfferPlanSpec,
  type AppleIapOfferCodeState,
  type ChangeSet,
  type InAppOfferOp,
  type ProductRef,
} from '@/lib/pricing';
import { RequestBudget } from '@/lib/utils/request-budget';

const connection = appleKeyConnection({ privateKey: 'unused', keyId: 'TESTKEY123', issuerId: '00000000-0000-0000-0000-000000000000', bundleId: 'com.example.app' });
const product: ProductRef = { platform: 'apple', type: 'inapp', id: IAP_ID, productId: IAP_SKU };
const NOW = '2026-12-30T00:00:00.000Z';
const fixture = JSON.parse(readFileSync(resolve(__dirname, '../../apple-connect/__tests__/fixtures/iap-offer-code-requests.schema.json'), 'utf8')) as {
  methods: Record<string, string[]>;
  schemas: Record<string, Schema>;
};

let store: FakeIapOfferCodes;
beforeEach(() => {
  store = new FakeIapOfferCodes().addInAppPurchase(IAP_ID, IAP_SKU, { USA: ['0.49', '0.99', '1.99'], GBR: ['0.49', '0.89', '1.79'] }, { USA: '1.99', GBR: '1.79' });
  appleApiRequest.mockReset();
  appleApiRequest.mockImplementation(store.handle);
  inAppPurchaseStoreRates.mockReset();
});

const adapter = () => new AppleAdapter({ ...connection, budget: new RequestBudget() });

function code(overrides: Partial<AppleIapOfferCodeState> = {}): AppleIapOfferCodeState {
  return {
    kind: 'apple.iapOfferCode',
    key: 'HALFCOINS',
    eligibilities: ['CHURNED_SPENDER', 'NON_SPENDER'],
    active: true,
    prices: {
      GB: { currency: 'GBP', amount: '0.89', pricePointId: iapPointId(IAP_ID, 'GBR', '0.89') },
      US: { currency: 'USD', amount: '0.99', pricePointId: iapPointId(IAP_ID, 'USA', '0.99') },
    },
    ...overrides,
  };
}

function planOf(target: ProductRef, ...specs: Array<{ kind: InAppOfferOp['kind']; before: AppleIapOfferCodeState | null; after: AppleIapOfferCodeState | null }>): { changeSet: ChangeSet; hash: string } {
  const ops = specs.map((s, i) => {
    const base = {
      id: `op-${String(i + 1).padStart(4, '0')}`,
      kind: s.kind,
      platform: 'apple' as const,
      target: { product: target, offer: { kind: 'apple.iapOfferCode' as const, key: (s.after ?? s.before)!.key } },
      before: s.before,
      after: s.after,
    };
    return { ...base, idempotencyKey: computeInAppOfferIdempotencyKey(base) };
  });
  const changeSet = parseChangeSet({ schemaVersion: CHANGESET_SCHEMA_VERSION, kind: CHANGESET_KIND, id: 'plan-iap', createdAt: NOW, app: { bundleId: 'com.example.app' }, ops });
  return { changeSet, hash: changeSetHash(changeSet) };
}

describe('in-app purchase offer code request bodies match the OpenAPI spec (4.6.1)', () => {
  it('create: name, eligibilities, the in-app purchase and inline prices; active-only PATCH; no DELETE exists', () => {
    const body = iapOfferCodeCreateBody({
      inAppPurchaseId: IAP_ID,
      name: 'HALFCOINS',
      customerEligibilities: ['NON_SPENDER'],
      prices: [
        { territory: 'US', pricePointId: 'pp-1' },
        { territory: 'GBR', pricePointId: 'pp-2' },
      ],
    });
    expect(validate(body, fixture.schemas.InAppPurchaseOfferCodeCreateRequest)).toEqual([]);
    expect(body.included).toEqual([
      { type: 'inAppPurchaseOfferPrices', id: '${price-USA}', relationships: { territory: { data: { type: 'territories', id: 'USA' } }, pricePoint: { data: { type: 'inAppPurchasePricePoints', id: 'pp-1' } } } },
      { type: 'inAppPurchaseOfferPrices', id: '${price-GBR}', relationships: { territory: { data: { type: 'territories', id: 'GBR' } }, pricePoint: { data: { type: 'inAppPurchasePricePoints', id: 'pp-2' } } } },
    ]);
    expect(validate(iapOfferCodeActiveBody('code-1', false), fixture.schemas.InAppPurchaseOfferCodeUpdateRequest)).toEqual([]);
    expect(fixture.methods['/v1/inAppPurchaseOfferCodes/{id}']).toEqual(['GET', 'PATCH']);
    expect(() => iapOfferCodeCreateBody({ inAppPurchaseId: IAP_ID, name: 'X', customerEligibilities: ['NON_SPENDER'], prices: [{ territory: 'US', pricePointId: 'a' }, { territory: 'USA', pricePointId: 'b' }] })).toThrow(/Two prices/);
  });
});

describe('reading in-app purchase offer codes', () => {
  it("reads an offer code and its prices from the in-app purchase's own v2 list; never code values", async () => {
    store.seed(IAP_ID, 'HALFCOINS', { USA: '0.99', GBR: '0.89' }, { customerEligibilities: ['NON_SPENDER', 'CHURNED_SPENDER'] });
    const [read] = await adapter().fetchOffers(product);
    expect(read.problems).toBeUndefined();
    expect(read.territoryProblems).toBeUndefined();
    expect(read.inApp?.offer).toEqual({
      ...code(),
      prices: {
        GB: { ...code().prices.GB, proceeds: '0.7' },
        US: { ...code().prices.US, proceeds: '0.7' },
      },
    });
    expect(read.status).toEqual({ active: true, productionCodeCount: 0, sandboxCodeCount: 0 });
    expect(store.calls.map((c) => `${c.apiVersion ?? 'v1'} ${c.endpoint}`)).toEqual([`v2 /inAppPurchases/${IAP_ID}/offerCodes`, `v1 /inAppPurchaseOfferCodes/${read.storeId}/prices`]);
    // Code values are never requested
    expect(JSON.stringify(store.calls)).not.toMatch(/oneTimeUseCodes|customCodes|values/);
  });

  it('marks a missing price point, an unknown eligibility and a territory priced twice as problems', async () => {
    store.seed(IAP_ID, 'NOPOINT', { USA: null });
    store.seed(IAP_ID, 'ODD', { USA: '0.99' }, { customerEligibilities: ['EVERYONE'] });
    const twice = store.seed(IAP_ID, 'TWICE', { USA: '0.99' });
    twice.prices.push({ id: 'dup', alpha3: 'USA', pointId: iapPointId(IAP_ID, 'USA', '0.49') });
    const offers = Object.fromEntries((await adapter().fetchOffers(product)).map((o) => [o.key, o]));
    expect(offers.NOPOINT.territoryProblems?.US).toMatch(/no price point/);
    expect(offers.ODD.problems?.join()).toMatch(/unknown customer eligibility "EVERYONE"/);
    expect(offers.TWICE.territoryProblems?.US).toMatch(/2 prices/);
    expect(offers.TWICE.prices.US).toBeUndefined();
  });
});

describe('applying in-app purchase offer codes', () => {
  it('creates an offer code once; re-applying sends nothing; undo deactivates it', async () => {
    const plan = planOf(product, { kind: 'createOffer', before: null, after: code() });
    const run = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash, verify: true, now: () => NOW });
    expect(run.status).toBe('completed');
    expect(run.ops[0]).toMatchObject({ status: 'ok', verified: true, response: { territories: 2 } });
    expect(store.writes()).toEqual(['POST /inAppPurchaseOfferCodes']);
    const sent = store.calls.find((c) => c.method === 'POST')!.body;
    expect(validate(sent, fixture.schemas.InAppPurchaseOfferCodeCreateRequest)).toEqual([]);

    const again = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash });
    expect(again.ops[0]).toMatchObject({ status: 'skipped', skipReason: 'ALREADY_AT_TARGET' });
    expect(store.writes()).toHaveLength(1);

    const undo = buildUndoChangeSet(plan.changeSet, run, { createdAt: NOW });
    expect(undo.ops[0]).toMatchObject({ kind: 'deactivateOffer' });
    const undone = await applyChangeSet(undo, { adapter: adapter(), confirm: changeSetHash(undo) });
    expect(undone.status).toBe('completed');
    expect(store.codes[0].attributes.active).toBe(false);
  });

  it('a create that took effect and then errored is found on resume, never sent twice', async () => {
    store.failNext('POST', /^\/inAppPurchaseOfferCodes$/, 500, true);
    const plan = planOf(product, { kind: 'createOffer', before: null, after: code() });
    const first = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash });
    expect(first.ops[0].status).toBe('failed');
    const resumed = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash, run: first });
    expect(resumed.status).toBe('completed');
    expect(store.writes()).toEqual(['POST /inAppPurchaseOfferCodes']);
    expect(store.codes).toHaveLength(1);
  });

  it('undo of a create that failed with a 5xx and created nothing is skipped, not a failure', async () => {
    store.failNext('POST', /^\/inAppPurchaseOfferCodes$/, 500);
    const plan = planOf(product, { kind: 'createOffer', before: null, after: code() });
    const first = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash });
    expect(first.ops[0].status).toBe('failed');
    expect(store.codes).toHaveLength(0);
    const undo = buildUndoChangeSet(plan.changeSet, first, { createdAt: NOW });
    expect(undo.ops[0]).toMatchObject({ kind: 'deactivateOffer' });
    const undone = await applyChangeSet(undo, { adapter: adapter(), confirm: changeSetHash(undo) });
    expect(undone.status).toBe('completed');
    expect(undone.ops[0]).toMatchObject({ status: 'skipped', skipReason: 'ALREADY_AT_TARGET' });
    expect(store.writes()).toEqual(['POST /inAppPurchaseOfferCodes']);
  });

  it("explains Apple's refusal of a duplicate name and keeps its status", async () => {
    store.seed(IAP_ID, 'HALFCOINS', { USA: '0.49' }, { active: false });
    // The existing code differs, so the plan is drifted and nothing is sent
    const plan = planOf(product, { kind: 'createOffer', before: null, after: code() });
    const run = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash });
    expect(run.ops[0]).toMatchObject({ status: 'failed', error: { code: 'STATE_CHANGED' } });
    expect(store.writes()).toEqual([]);

    store.failNext('POST', /^\/inAppPurchaseOfferCodes$/, 409);
    const other = planOf(product, { kind: 'createOffer', before: null, after: code({ key: 'OTHER' }) });
    const refused = await applyChangeSet(other.changeSet, { adapter: adapter(), confirm: other.hash });
    expect(refused.ops[0].error).toMatchObject({ status: 409 });
    expect(refused.ops[0].error?.message).toMatch(/Apple refused to create the .*"OTHER".*unique for this in-app purchase/);
  });

  it('deactivates and reactivates an existing offer code by its store ID', async () => {
    const seeded = store.seed(IAP_ID, 'HALFCOINS', { USA: '0.99', GBR: '0.89' }, { customerEligibilities: ['NON_SPENDER', 'CHURNED_SPENDER'] });
    const plan = planOf(product, { kind: 'deactivateOffer', before: code(), after: code({ active: false }) });
    const run = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash });
    expect(run.status).toBe('completed');
    expect(store.writes()).toEqual([`PATCH /inAppPurchaseOfferCodes/${seeded.id}`]);
    expect(seeded.attributes.active).toBe(false);
    const back = planOf(product, { kind: 'activateOffer', before: code({ active: false }), after: code() });
    expect((await applyChangeSet(back.changeSet, { adapter: adapter(), confirm: back.hash })).status).toBe('completed');
    expect(seeded.attributes.active).toBe(true);
  });
});

describe('planning offer codes from an offer plan spec', () => {
  it('finds the in-app purchase by product ID, snaps to its price points, and the plan applies', async () => {
    const spec = parseOfferPlanSpec({
      kind: 'pricingkit.offerPlanSpec',
      schemaVersion: 1,
      app: { bundleId: 'com.example.app' },
      inAppOffers: [
        {
          id: 'HALFCOINS',
          kind: 'apple.iapOfferCode',
          product: IAP_SKU,
          pricing: { type: 'percentOfCurrent', percent: '50', basis: 'perPeriod', snap: 'floor' },
          apple: { eligibilities: ['NON_SPENDER', 'CHURNED_SPENDER'] },
        },
      ],
    });
    const plan = await adapter().planOffers({ app: spec.app, offers: spec.offers, inAppOffers: spec.inAppOffers, createdAt: NOW });
    expect(plan.inAppEntries?.[0]).toMatchObject({ action: 'create', opId: 'op-0001' });
    expect(plan.changeSet.ops[0]).toMatchObject({ kind: 'createOffer', target: { product }, after: code() });
    expect(store.writes()).toEqual([]);
    // Price points of the priced territories, 10 per request, from the v2 endpoint
    expect(store.calls.filter((c) => c.endpoint.endsWith('/pricePoints')).map((c) => c.apiVersion)).toEqual(['v2']);

    const run = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash, verify: true });
    expect(run.status).toBe('completed');
    expect(store.codes).toHaveLength(1);
  });
});

describe('strategy offer codes and the App Store conversion (PRI-197)', () => {
  it("reads Apple's conversion for a later strategy offer that needs it, after an earlier one on the same in-app purchase didn't (PRI-274)", async () => {
    // GB billed in a currency no offline table has: only Apple's conversion prices it
    store.setCurrency('GBR', 'XQQ');
    inAppPurchaseStoreRates.mockResolvedValue({ store: 'app-store', regions: { GB: { currency: 'XQQ', unitsPerUsd: 0.9 } } });
    const strategy = { type: 'strategy', strategy: 'direct', base: { territory: 'US', amount: '0.99' } };
    const spec = parseOfferPlanSpec({
      kind: 'pricingkit.offerPlanSpec',
      schemaVersion: 1,
      app: { bundleId: 'com.example.app' },
      inAppOffers: [
        { id: 'USONLY', kind: 'apple.iapOfferCode', product: IAP_SKU, pricing: strategy, territories: ['US'], apple: { eligibilities: ['NON_SPENDER'] } },
        { id: 'EVERYWHERE', kind: 'apple.iapOfferCode', product: IAP_SKU, pricing: strategy, apple: { eligibilities: ['NON_SPENDER'] } },
      ],
    });
    const plan = await adapter().planOffers({ app: spec.app, offers: spec.offers, inAppOffers: spec.inAppOffers, createdAt: NOW });
    expect(inAppPurchaseStoreRates).toHaveBeenCalledTimes(1);
    expect(inAppPurchaseStoreRates.mock.calls[0][1]).toBe(IAP_ID);
    const everywhere = plan.changeSet.ops.find((op) => (op as InAppOfferOp).target.offer.key === 'EVERYWHERE') as InAppOfferOp;
    expect(Object.keys((everywhere.after as AppleIapOfferCodeState).prices).sort()).toEqual(['GB', 'US']);
    expect((everywhere.after as AppleIapOfferCodeState).prices.GB).toMatchObject({ currency: 'XQQ', amount: '0.89' });
  });

  it("doesn't read Apple's conversion when no strategy offer needs it", async () => {
    const spec = parseOfferPlanSpec({
      kind: 'pricingkit.offerPlanSpec',
      schemaVersion: 1,
      app: { bundleId: 'com.example.app' },
      inAppOffers: [
        { id: 'EVERYWHERE', kind: 'apple.iapOfferCode', product: IAP_SKU, pricing: { type: 'strategy', strategy: 'direct', base: { territory: 'US', amount: '0.99' } }, apple: { eligibilities: ['NON_SPENDER'] } },
      ],
    });
    await adapter().planOffers({ app: spec.app, offers: spec.offers, inAppOffers: spec.inAppOffers, createdAt: NOW });
    expect(inAppPurchaseStoreRates).not.toHaveBeenCalled();
  });
});

describe('app ownership', () => {
  it("refuses an in-app purchase ID that the app's own list doesn't give for the product ID, before any offer read or write", async () => {
    const plan = planOf({ ...product, id: '6499999999' }, { kind: 'createOffer', before: null, after: code() });
    const run = await applyChangeSet(plan.changeSet, { adapter: adapter(), confirm: plan.hash });
    expect(run.ops[0].error).toMatchObject({ code: 'APP_MISMATCH', status: 409 });
    expect(store.writes()).toEqual([]);
    expect(store.calls.some((c) => c.endpoint.includes('offerCodes'))).toBe(false);

    const missing = planOf({ ...product, productId: 'com.other.app.coins' }, { kind: 'createOffer', before: null, after: code() });
    const notFound = await applyChangeSet(missing.changeSet, { adapter: adapter(), confirm: missing.hash });
    expect(notFound.ops[0].error).toMatchObject({ code: 'NOT_FOUND', status: 404 });
  });

  it('a change set naming an App Store in-app purchase without its product ID is refused when read', () => {
    expect(() => planOf({ platform: 'apple', type: 'inapp', id: IAP_ID }, { kind: 'createOffer', before: null, after: code() })).toThrow(/product ID/);
  });
});
