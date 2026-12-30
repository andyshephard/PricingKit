// The web app's Google Play one-time product offer routes (PRI-253) against
// the stateful fake (googlePlayFetch mocked): list, plan (reads only), apply
// with the reviewed hash, and every refusal before a write.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('@/lib/google-play/client', async (importOriginal) => ({ ...(await importOriginal<object>()), googlePlayFetch: vi.fn() }));
const getExchangeRates = vi.fn();
vi.mock('@/lib/exchange-rates/client', () => ({ getExchangeRates: () => getExchangeRates() }));

import { googlePlayFetch } from '@/lib/google-play/client';
import { googleHeaders } from '@/app/api/__tests__/helpers';
import { discountedOfferResource, FakePlayOneTimeOffers, OT_PKG, OT_PRODUCT } from '@/lib/adapters/__tests__/fake-play-one-time-offers';
import { GET as list } from '../route';
import { POST as plan } from '../plan/route';
import { POST as apply } from '../apply/route';
import { changeSetHash, computeInAppOfferIdempotencyKey, parseChangeSet } from '@/lib/pricing';

const fetchMock = vi.mocked(googlePlayFetch);
let store: FakePlayOneTimeOffers;

beforeEach(() => {
  store = new FakePlayOneTimeOffers();
  fetchMock.mockReset();
  fetchMock.mockImplementation(store.handle as never);
  getExchangeRates.mockReset();
  getExchangeRates.mockRejectedValue(new Error('no operator key'));
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

const url = (path: string) => `http://localhost/api/products/${OT_PRODUCT}/offers${path}`;
const ctx = { params: Promise.resolve({ sku: OT_PRODUCT }) };

function post(handler: typeof plan, path: string, body: unknown, headers: Record<string, string> = googleHeaders(OT_PKG)) {
  return handler(new NextRequest(url(path), { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) }), ctx);
}

const create = { action: 'create', id: 'spring', pricing: { type: 'percentOfCurrent', percent: '75' } };

describe('/api/products/[sku]/offers', () => {
  it('lists the offers of the first purchase option', async () => {
    store.seed(discountedOfferResource());
    const response = await list(new NextRequest(url(''), { headers: googleHeaders(OT_PKG) }), ctx);
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.purchaseOptionId).toBe('buy');
    expect(json.offers[0]).toMatchObject({ kind: 'play.oneTimeOffer', key: 'winter-sale' });
  });

  it('plans a create (reads only), then applies it with the hash; the wrong hash sends nothing', async () => {
    const planned = await post(plan, '/plan', create);
    expect(planned.status).toBe(200);
    const { changeSet, hash, entry } = await planned.json();
    expect(entry).toMatchObject({ action: 'create', refusals: [] });
    expect(changeSet.ops[0].after.regions.US.price).toEqual({ type: 'absoluteDiscount', currency: 'USD', amount: '1.25' });
    expect(store.writes()).toEqual([]);

    const wrong = await post(apply, '/apply', { changeSet, confirm: '0'.repeat(32) });
    expect(wrong.status).toBe(409);
    expect(store.writes()).toEqual([]);

    const applied = await post(apply, '/apply', { changeSet, confirm: hash });
    expect(applied.status).toBe(200);
    expect((await applied.json()).run.status).toBe('completed');
    expect(store.offers.get('spring')?.state).toBe('ACTIVE');
  });

  it('plans a strategy-priced create (PRI-257) at the operator rates, and percent / fixed with rounding', async () => {
    getExchangeRates.mockResolvedValue({ base: 'USD', rates: { USD: 1, GBP: 0.8, EUR: 0.9 }, timestamp: Date.parse('2026-12-29T10:00:00Z') / 1000, fetchedAt: '2026-12-29T11:00:00Z' });
    const strategy = { type: 'strategy', strategy: 'direct', base: { territory: 'US', amount: '2.99' }, rounding: 'none' };
    const planned = await post(plan, '/plan', { ...create, pricing: strategy });
    expect(planned.status).toBe(200);
    const { changeSet, entry } = await planned.json();
    // GB 2.99 x 0.8 = 2.39: 3.99 - 2.39 = 1.60 off
    expect(changeSet.ops[0].after.regions.GB.price).toEqual({ type: 'absoluteDiscount', currency: 'GBP', amount: '1.6' });
    expect(entry.strategy).toMatchObject({ strategy: 'direct', base: { territory: 'US', amount: '2.99' } });
    expect(entry.warnings.join('\n')).toMatch(/2026-12-29/);
    expect(store.writes()).toEqual([]);

    const rounded = await post(plan, '/plan', { ...create, pricing: { type: 'fixed', prices: { US: '2.5' }, rounding: 'round-up' } });
    expect((await rounded.json()).changeSet.ops[0].after.regions.US.price).toEqual({ type: 'absoluteDiscount', currency: 'USD', amount: '2' }); // 4.99 - 2.99
    const bad = await post(plan, '/plan', { ...create, pricing: { ...strategy, base: { territory: 'US', amount: '10000000000' } } });
    expect(bad.status).toBe(400);
  });

  it('plans activate/deactivate; refuses a delete, another product, another app and bad input', async () => {
    store.seed(discountedOfferResource());
    const off = await post(plan, '/plan', { action: 'deactivate', offer: 'winter-sale' });
    const { changeSet, hash } = await off.json();
    expect(changeSet.ops[0].kind).toBe('deactivateOffer');
    expect((await post(plan, '/plan', { action: 'delete', offer: 'winter-sale' })).status).toBe(400);
    expect((await post(plan, '/plan', { ...create, pricing: { type: 'free' } })).status).toBe(400);
    expect((await post(plan, '/plan', { ...create, id: 'Not Valid' })).status).toBe(400);

    const asDelete = { ...changeSet, ops: [{ ...changeSet.ops[0], kind: 'deleteOffer', after: null }] };
    expect((await post(apply, '/apply', { changeSet: asDelete, confirm: hash })).status).toBe(400);
    const otherProduct = { ...changeSet, ops: [{ ...changeSet.ops[0], target: { ...changeSet.ops[0].target, product: { ...changeSet.ops[0].target.product, productId: 'gems' } } }] };
    expect((await post(apply, '/apply', { changeSet: otherProduct, confirm: hash })).status).toBe(400);
    expect((await post(apply, '/apply', { changeSet, confirm: hash }, googleHeaders('com.other.app'))).status).toBe(409);
    expect(store.writes()).toEqual([]);
  });

  it("refuses a correctly hashed plan with an op on another purchase option of the product, nothing sent", async () => {
    const planned = await post(plan, '/plan', create);
    const { changeSet } = await planned.json();
    const op = changeSet.ops[0];
    const { id: _id, idempotencyKey: _key, ...rest } = op;
    const other = { ...rest, target: { product: { ...op.target.product, purchaseOptionId: 'other' }, offer: { ...op.target.offer, key: 'other-sale' } }, after: { ...op.after, key: 'other-sale' } };
    const twoOps = parseChangeSet({ ...changeSet, ops: [op, { id: 'op-0002', ...other, idempotencyKey: computeInAppOfferIdempotencyKey(other) }] });
    const response = await post(apply, '/apply', { changeSet: twoOps, confirm: changeSetHash(twoOps) });
    expect(response.status).toBe(400);
    expect((await response.json()).code).toBe('UNSUPPORTED_OPERATION');
    expect(store.writes()).toEqual([]);
    expect(store.calls.some((c) => c.path.includes('/purchaseOptions/other/'))).toBe(false);
  });
});
