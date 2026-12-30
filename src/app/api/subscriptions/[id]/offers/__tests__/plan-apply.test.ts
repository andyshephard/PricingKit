// The web app's Google Play offer edit routes (PRI-250) end to end against
// the stateful Play fake (googlePlayFetch mocked): plan (reads only), apply
// with the reviewed hash, and every refusal before a write.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('@/lib/google-play/client', async (importOriginal) => ({ ...(await importOriginal<object>()), googlePlayFetch: vi.fn() }));

import { googlePlayFetch } from '@/lib/google-play/client';
import { planPlayOfferLifecycle, type ChangeSet, type PlayOfferOp } from '@/lib/pricing';
import { googleHeaders, TEST_GOOGLE_TOKEN } from '@/app/api/__tests__/helpers';
import { PlayAdapter } from '@/lib/adapters/play';
import { HeaderTokenSource } from '@/lib/token-source';
import { FakePlayOffers, PKG, PRODUCT, retentionOfferResource, trialOfferResource } from '@/lib/adapters/__tests__/fake-play-offers';
const getExchangeRates = vi.fn();
vi.mock('@/lib/exchange-rates/client', () => ({ getExchangeRates: () => getExchangeRates() }));

import { POST as plan } from '../plan/route';
import { POST as apply } from '../apply/route';

const fetchMock = vi.mocked(googlePlayFetch);
let store: FakePlayOffers;

beforeEach(() => {
  store = new FakePlayOffers();
  store.seed('annual', retentionOfferResource());
  fetchMock.mockReset();
  fetchMock.mockImplementation(store.handle as never);
  getExchangeRates.mockReset();
  getExchangeRates.mockRejectedValue(new Error('no operator key'));
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

function post(handler: typeof plan, path: string, body: unknown, headers = googleHeaders(PKG)) {
  const request = new NextRequest(`http://localhost/api/subscriptions/${PRODUCT}/offers/${path}`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return handler(request, { params: Promise.resolve({ id: PRODUCT }) });
}

async function planEdit(body: Record<string, unknown>) {
  const response = await post(plan, 'plan', { action: 'edit', basePlanId: 'annual', offerId: 'annual-half-off', ...body });
  return { status: response.status, json: await response.json() };
}

const fixedPrices = { phases: [{ type: 'fixed', prices: { US: '24.99', GB: '19.99', JP: '3900' } }] };

describe('POST /api/subscriptions/[id]/offers/plan', () => {
  it('plans a price edit from what Play holds, writing nothing', async () => {
    const { status, json } = await planEdit(fixedPrices);
    expect(status).toBe(200);
    expect(json.hash).toMatch(/^[0-9a-f]{32}$/);
    expect(json.entry).toMatchObject({ action: 'updatePrices', refusals: [] });
    const op = json.changeSet.ops[0] as PlayOfferOp;
    expect(op).toMatchObject({ kind: 'updateOfferPrices', platform: 'google', target: { product: { productId: PRODUCT, basePlanId: 'annual' } } });
    expect(op.after!.phases[0].regions.US).toEqual({ type: 'price', currency: 'USD', amount: '24.99' });
    expect(json.entry.play.rows.map((r: { region: string }) => r.region)).toEqual(['GB', 'JP', 'US']);
    expect(store.writes()).toEqual([]);
  });

  it('plans percent-of-current with Play prices, tags with consent, and activate/deactivate', async () => {
    const pct = await planEdit({ phases: [{ type: 'percentOfCurrent', percent: '40' }] });
    expect(pct.status).toBe(200);
    expect(pct.json.changeSet.ops[0].after.phases[0].regions.US).toMatchObject({ type: 'price', currency: 'USD' });

    const noConsent = await planEdit({ tags: ['rc-customer-center'] });
    expect(noConsent.json.entry.refusals[0].code).toBe('TAG_REMOVAL');
    expect(noConsent.json.changeSet.ops).toEqual([]);
    const consent = await planEdit({ tags: ['rc-customer-center'], allowTagRemoval: true });
    expect(consent.json.changeSet.ops[0].kind).toBe('updateOffer');

    const deactivate = await post(plan, 'plan', { action: 'deactivate', basePlanId: 'annual', offerId: 'annual-half-off' });
    expect((await deactivate.json()).changeSet.ops[0].kind).toBe('deactivateOffer');
    const activate = await post(plan, 'plan', { action: 'activate', basePlanId: 'annual', offerId: 'annual-half-off' });
    expect(activate.status).toBe(422);
    expect(store.writes()).toEqual([]);
  });

  it('plans a phase priced by a strategy, with the per-region multiplier and source (PRI-257)', async () => {
    const custom = { type: 'strategy', strategy: 'custom', base: { territory: 'US', amount: '30' }, multipliers: { US: '1', GB: '0.9' } };
    const { status, json } = await planEdit({ phases: [custom] });
    expect(status).toBe(200);
    expect(json.entry.strategy).toMatchObject({ strategy: 'custom', base: { territory: 'US', amount: '30' } });
    expect(json.entry.strategy.territories.GB).toMatchObject({ multiplier: '0.9', source: 'custom' });
    // A region the table leaves out is priced from PPP and marked, never 1.0
    expect(Object.keys(json.entry.strategy.filled)).toContain('JP');
    expect(json.entry.strategy.territories.JP).toMatchObject({ source: 'ppp-fill' });
    expect(json.changeSet.ops[0].after.phases[0].regions.GB).toMatchObject({ type: 'price', currency: 'GBP' });
    expect(json.entry.warnings.some((w: string) => /Priced by the custom strategy from US 30/.test(w))).toBe(true);
    expect(store.writes()).toEqual([]);

    // With the operator's rates: recorded per region as the rule's rates
    getExchangeRates.mockResolvedValue({ base: 'USD', rates: { USD: 1, GBP: 0.5, JPY: 150 }, timestamp: Date.parse('2030-01-02T00:00:00Z') / 1000, fetchedAt: '2030-01-02T00:00:00Z' });
    const live = await planEdit({ phases: [{ type: 'strategy', strategy: 'direct', base: { territory: 'US', amount: '30' }, rounding: 'none' }] });
    expect(live.status).toBe(200);
    expect(live.json.entry.strategy.territories.GB).toMatchObject({ exchangeRate: '0.5', exchangeRateSource: 'spec' });
    expect(live.json.entry.warnings.some((w: string) => /exchange rates of 2030-01-02/.test(w))).toBe(true);

    const rounded = await planEdit({ phases: [{ type: 'percentOfCurrent', percent: '40', rounding: 'nearest-99' }] });
    expect(rounded.status).toBe(200);
    expect((await planEdit({ phases: [{ type: 'strategy', strategy: 'custom', base: { territory: 'US', amount: '30' } }] })).status).toBe(400);
    expect((await planEdit({ phases: [{ type: 'fixed', prices: { US: '24.99' }, rounding: 'nearest-tier' }] })).status).toBe(400);
  });

  it("refuses bad input, another package's subscription and an unknown base plan", async () => {
    expect((await planEdit({ phases: [{ type: 'fixed', prices: { US: '1e3' } }] })).status).toBe(400);
    expect((await planEdit({ tags: ['Bad Tag'] })).status).toBe(400);
    expect((await post(plan, 'plan', { action: 'delete', basePlanId: 'annual', offerId: 'annual-half-off' })).status).toBe(400);
    expect((await post(plan, 'plan', { action: 'edit', basePlanId: 'nope', offerId: 'annual-half-off' })).status).toBe(404);
    store.subscription.packageName = 'com.other.app';
    const other = await planEdit(fixedPrices);
    expect(other.status).toBe(409);
    expect(other.json.code).toBe('APP_MISMATCH');
    expect(store.writes()).toEqual([]);
  });
});

describe('POST /api/subscriptions/[id]/offers/apply', () => {
  async function planned(body: Record<string, unknown> = fixedPrices): Promise<{ changeSet: ChangeSet; hash: string }> {
    const { json } = await planEdit(body);
    return { changeSet: json.changeSet, hash: json.hash };
  }

  it('applies the reviewed plan with its hash and returns the run log', async () => {
    const { changeSet, hash } = await planned();
    const response = await post(apply, 'apply', { basePlanId: 'annual', changeSet, confirm: hash });
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.run.status).toBe('completed');
    expect(json.summary).toMatchObject({ ok: 1, failed: 0 });
    expect(store.writes()).toEqual([expect.stringMatching(/^PATCH .*annual-half-off/)]);
    const phases = store.offer('annual', 'annual-half-off')!.phases as Array<{ regionalConfigs: Array<{ regionCode: string; price?: unknown }> }>;
    expect(phases[0].regionalConfigs.find((c) => c.regionCode === 'US')!.price).toMatchObject({ currencyCode: 'USD', units: '24' });
  });

  it('refuses a wrong hash without naming the right one, and writes nothing', async () => {
    const { changeSet, hash } = await planned();
    const response = await post(apply, 'apply', { basePlanId: 'annual', changeSet, confirm: '0'.repeat(32) });
    expect(response.status).toBe(409);
    expect(JSON.stringify(await response.json())).not.toContain(hash);
    expect(store.writes()).toEqual([]);
  });

  it("refuses another package's plan, another base plan's or subscription's offer, and deleteOffer", async () => {
    const { changeSet, hash } = await planned();
    const other = await post(apply, 'apply', { basePlanId: 'annual', changeSet, confirm: hash }, googleHeaders('com.other.app'));
    expect(other.status).toBe(409);
    expect((await post(apply, 'apply', { basePlanId: 'monthly', changeSet, confirm: hash })).status).toBe(400);
    const elsewhere = structuredClone(changeSet);
    (elsewhere.ops[0] as PlayOfferOp).target.product = { platform: 'google', type: 'subscription', productId: 'com.example.other', basePlanId: 'annual' };
    expect((await post(apply, 'apply', { basePlanId: 'annual', changeSet: elsewhere, confirm: hash })).status).toBe(400);

    store.seed('annual', trialOfferResource('DRAFT'));
    const annual = { platform: 'google' as const, type: 'subscription' as const, productId: PRODUCT, basePlanId: 'annual' };
    const offers = await new PlayAdapter({ tokens: new HeaderTokenSource('google', TEST_GOOGLE_TOKEN, 'google'), packageName: PKG }).fetchOffers(annual);
    const del = planPlayOfferLifecycle({
      app: { packageName: PKG },
      product: annual,
      existing: offers,
      key: 'new-customer-trial',
      action: 'delete',
      regionsVersion: '2025/03',
    });
    const refused = await post(apply, 'apply', { basePlanId: 'annual', changeSet: del.changeSet, confirm: del.hash });
    expect(refused.status).toBe(400);
    expect((await refused.json()).error).toMatch(/deleting an offer/);
    expect(store.writes()).toEqual([]);
  });

  it('writes nothing when the offer changed on Play since the plan (STATE_CHANGED)', async () => {
    const { changeSet, hash } = await planned();
    const changed = retentionOfferResource();
    (changed.phases as Array<{ regionalConfigs: Array<Record<string, unknown>> }>)[0].regionalConfigs[2] = { regionCode: 'US', relativeDiscount: 0.4 };
    store.seed('annual', changed);
    const response = await post(apply, 'apply', { basePlanId: 'annual', changeSet, confirm: hash });
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.run.status).not.toBe('completed');
    expect(json.run.ops[0]).toMatchObject({ status: 'failed', error: { code: 'STATE_CHANGED' } });
    expect(store.writes()).toEqual([]);
  });

  it('deactivates an active offer', async () => {
    const { changeSet, hash } = await (await post(plan, 'plan', { action: 'deactivate', basePlanId: 'annual', offerId: 'annual-half-off' })).json();
    const response = await post(apply, 'apply', { basePlanId: 'annual', changeSet, confirm: hash });
    expect((await response.json()).run.status).toBe('completed');
    expect(store.offer('annual', 'annual-half-off')!.state).toBe('INACTIVE');
  });

  it("answers STORE_REFUSED_TOKEN with the run log when Google refuses the token mid-run", async () => {
    const { changeSet, hash } = await planned();
    store.failNext((c) => c.method === 'PATCH', 401);
    const response = await post(apply, 'apply', { basePlanId: 'annual', changeSet, confirm: hash });
    expect(response.status).toBe(401);
    const json = await response.json();
    expect(json.code).toBe('STORE_REFUSED_TOKEN');
    expect(json.run.ops[0].status).toBe('failed');
  });
});
