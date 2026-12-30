// The web app's App Store in-app purchase offer code routes (PRI-253) against
// the stateful fake (appleApiRequest mocked): list, plan, apply with the hash,
// and refusals before a write.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const appleApiRequest = vi.fn();
vi.mock('@/lib/apple-connect/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/apple-connect/client')>();
  return { ...actual, appleApiRequest: (...args: unknown[]) => appleApiRequest(...args), getAppIdForBundleId: vi.fn(async () => 'app-1') };
});

import { appleHeaders } from '@/app/api/__tests__/helpers';
import { FakeIapOfferCodes, IAP_ID, IAP_SKU } from '@/lib/adapters/__tests__/fake-apple-iap-offer-codes';
import { GET as list } from '../route';
import { POST as plan } from '../plan/route';
import { POST as apply } from '../apply/route';

let store: FakeIapOfferCodes;
beforeEach(() => {
  store = new FakeIapOfferCodes().addInAppPurchase(IAP_ID, IAP_SKU, { USA: ['0.49', '0.99', '1.99'], GBR: ['0.49', '0.89', '1.79'] }, { USA: '1.99', GBR: '1.79' });
  appleApiRequest.mockReset();
  appleApiRequest.mockImplementation(store.handle);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

const url = (path: string) => `http://localhost/api/apple/products/${IAP_SKU}/offers${path}`;
const ctx = { params: Promise.resolve({ id: IAP_SKU }) };
const post = (handler: typeof plan, path: string, body: unknown) =>
  handler(new NextRequest(url(path), { method: 'POST', headers: { ...appleHeaders(), 'content-type': 'application/json' }, body: JSON.stringify(body) }), ctx);

const create = { action: 'create', id: 'HALFCOINS', pricing: { type: 'percentOfCurrent', percent: '50' }, eligibilities: ['NON_SPENDER'] };

describe('/api/apple/products/[id]/offers', () => {
  it('lists the offer codes of the in-app purchase found by product ID', async () => {
    store.seed(IAP_ID, 'OLD', { USA: '0.99' });
    const response = await list(new NextRequest(url(''), { headers: appleHeaders() }), ctx);
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.product).toEqual({ platform: 'apple', type: 'inapp', id: IAP_ID, productId: IAP_SKU });
    expect(json.offers[0]).toMatchObject({ kind: 'apple.iapOfferCode', key: 'OLD' });
  });

  it('plans a create, applies it with the hash; deactivate plans; delete and Play pricing are refused', async () => {
    const planned = await post(plan, '/plan', create);
    expect(planned.status).toBe(200);
    const { changeSet, hash } = await planned.json();
    expect(changeSet.ops[0]).toMatchObject({ kind: 'createOffer', after: { prices: { US: { amount: '0.99' }, GB: { amount: '0.89' } } } });
    expect(store.writes()).toEqual([]);
    const applied = await post(apply, '/apply', { changeSet, confirm: hash });
    expect(applied.status).toBe(200);
    expect(store.codes).toHaveLength(1);

    const off = await post(plan, '/plan', { action: 'deactivate', offer: 'HALFCOINS' });
    expect((await off.json()).changeSet.ops[0].kind).toBe('deactivateOffer');
    expect((await post(plan, '/plan', { action: 'delete', offer: 'HALFCOINS' })).status).toBe(400);
    expect((await post(plan, '/plan', { ...create, pricing: { type: 'play.relativeDiscount', fraction: '0.5' } })).status).toBe(400);
    expect((await post(plan, '/plan', { ...create, eligibilities: [] })).status).toBe(400);
  });

  it('refuses a plan for another product and an unknown product', async () => {
    const { changeSet, hash } = await (await post(plan, '/plan', create)).json();
    const other = { ...changeSet, ops: [{ ...changeSet.ops[0], target: { ...changeSet.ops[0].target, product: { ...changeSet.ops[0].target.product, productId: 'com.other.coins' } } }] };
    expect((await post(apply, '/apply', { changeSet: other, confirm: hash })).status).toBe(400);
    const missing = await plan(
      new NextRequest('http://localhost/api/apple/products/com.missing/offers/plan', { method: 'POST', headers: { ...appleHeaders(), 'content-type': 'application/json' }, body: JSON.stringify(create) }),
      { params: Promise.resolve({ id: 'com.missing' }) }
    );
    expect(missing.status).toBe(404);
    expect(store.writes()).toEqual([]);
  });
});
