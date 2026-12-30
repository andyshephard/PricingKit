// A store that refuses the token (401) must answer like every other store
// refusal: storeRefusedTokenResponse (code STORE_REFUSED_TOKEN, a Date header,
// no precheck marker), so apiFetch retries a read once and then shows the
// Connect prompt. A bare 401 (no Date, no code) or a 500 does neither.
//
// The source scan below also refuses any 401 built outside
// src/middleware/auth.ts: routes reach it only through the helpers there.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { NextRequest } from 'next/server';
import { GooglePlayApiError } from '@/lib/google-play/client';
import { AUTH_STAGE_HEADER, STORE_REFUSED_TOKEN } from '@/middleware/auth';
import { appleHeaders, googleHeaders } from './helpers';
import { planPlayOfferLifecycle } from '@/lib/pricing';

const google = vi.hoisted(() => ({
  listInAppProducts: vi.fn(),
  getInAppProduct: vi.fn(),
  getInAppProductRaw: vi.fn(),
  updateInAppProductPrices: vi.fn(),
  deleteRegionPrice: vi.fn(),
  listSubscriptions: vi.fn(),
  getSubscription: vi.fn(),
  updateBasePlanPrices: vi.fn(),
  deleteBasePlanRegionPrice: vi.fn(),
  fetchOffers: vi.fn(),
  fetchSubscriptionOffers: vi.fn(),
  planOfferEdit: vi.fn(),
  verifyProduct: vi.fn(),
  appleSubscription: vi.fn(),
}));

vi.mock('@/lib/google-play/products', () => ({
  listInAppProducts: google.listInAppProducts,
  getInAppProduct: google.getInAppProduct,
  getInAppProductRaw: google.getInAppProductRaw,
  updateInAppProductPrices: google.updateInAppProductPrices,
  deleteRegionPrice: google.deleteRegionPrice,
}));
vi.mock('@/lib/google-play/subscriptions', () => ({
  listSubscriptions: google.listSubscriptions,
  getSubscription: google.getSubscription,
  updateBasePlanPrices: google.updateBasePlanPrices,
  deleteBasePlanRegionPrice: google.deleteBasePlanRegionPrice,
}));
vi.mock('@/lib/adapters/play', () => ({
  PlayAdapter: class {
    fetchOffers = google.fetchOffers;
    fetchSubscriptionOffers = google.fetchSubscriptionOffers;
    planOfferEdit = google.planOfferEdit;
    verifyApp = () => undefined;
    verifyProduct = google.verifyProduct;
  },
}));
vi.mock('@/lib/apple-connect', () => ({
  getInAppPurchase: vi.fn(),
  getBaseTerritoryForProduct: vi.fn(),
  listInAppPurchasePriceEntries: vi.fn(),
  getSubscription: google.appleSubscription,
  getSubscriptionById: vi.fn(),
  getSubscriptionPrices: vi.fn(),
}));

import * as products from '../products/route';
import * as product from '../products/[sku]/route';
import * as subscriptions from '../subscriptions/route';
import * as subscription from '../subscriptions/[id]/route';
import * as offers from '../subscriptions/[id]/offers/route';
import * as offersPlan from '../subscriptions/[id]/offers/plan/route';
import * as offersApply from '../subscriptions/[id]/offers/apply/route';
import * as exportRoute from '../export/route';

/** A one-op Play offer plan (activate) for premium/monthly in the signed-in package */
function playOfferPlan() {
  const product = { platform: 'google' as const, type: 'subscription' as const, productId: 'premium', basePlanId: 'monthly' };
  const offer = {
    kind: 'play.offer' as const,
    key: 'winback',
    state: 'INACTIVE' as const,
    phases: [{ duration: 'P1M', recurrenceCount: 1, regions: { US: { type: 'relativeDiscount' as const, fraction: '0.5' } } }],
    targeting: { type: 'developerDetermined' as const },
    tags: [],
    regions: { US: { newSubscriberAvailability: true } },
  };
  const existing = [{ kind: 'play.offer' as const, storeId: 'premium/monthly/winback', key: 'winback', mode: null, duration: null, prices: {}, play: { productId: 'premium', basePlanId: 'monthly', offer } }];
  return planPlayOfferLifecycle({ app: { packageName: 'com.example.app' }, product, existing, key: 'winback', action: 'activate', createdAt: '2030-01-01T00:00:00Z' }).changeSet;
}

const refused = () => new GooglePlayApiError({ code: 401, message: 'Request had invalid authentication credentials.' });

function req(path: string, method = 'GET', body?: unknown, headers: Record<string, string> = googleHeaders()) {
  return new NextRequest(`http://localhost${path}`, {
    method,
    headers: { ...headers, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

const USD = { currencyCode: 'USD', units: '9', nanos: 990000000 };
const sku = { params: Promise.resolve({ sku: 'coins' }) };
const id = () => ({ params: Promise.resolve({ id: 'premium' }) });

async function expectStoreRefused(res: Response) {
  expect(res.status).toBe(401);
  expect(res.headers.get('Date')).toBeTruthy();
  expect(res.headers.get(AUTH_STAGE_HEADER)).toBeNull();
  const json = await res.json();
  expect(json.code).toBe(STORE_REFUSED_TOKEN);
  expect(json.stage).toBeUndefined();
  // The store's own message isn't forwarded
  expect(json.error).not.toMatch(/invalid authentication credentials/);
}

beforeEach(() => {
  for (const mock of Object.values(google)) mock.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('a Google 401 becomes STORE_REFUSED_TOKEN', () => {
  const cases: Array<[string, () => Promise<Response>, () => void]> = [
    ['GET /api/products', () => products.GET(req('/api/products')), () => google.listInAppProducts.mockRejectedValue(refused())],
    ['GET /api/products/[sku]', () => product.GET(req('/api/products/coins'), sku), () => google.getInAppProduct.mockRejectedValue(refused())],
    [
      'PATCH /api/products/[sku]',
      () => product.PATCH(req('/api/products/coins', 'PATCH', { prices: { US: USD } }), sku),
      () => google.updateInAppProductPrices.mockRejectedValue(refused()),
    ],
    [
      'DELETE /api/products/[sku]',
      () => product.DELETE(req('/api/products/coins', 'DELETE', { regionCode: 'US' }), sku),
      () => google.deleteRegionPrice.mockRejectedValue(refused()),
    ],
    ['GET /api/subscriptions', () => subscriptions.GET(req('/api/subscriptions')), () => google.listSubscriptions.mockRejectedValue(refused())],
    ['GET /api/subscriptions/[id]', () => subscription.GET(req('/api/subscriptions/premium'), id()), () => google.getSubscription.mockRejectedValue(refused())],
    [
      'PATCH /api/subscriptions/[id]',
      () =>
        subscription.PATCH(
          req('/api/subscriptions/premium', 'PATCH', { basePlanId: 'monthly', regionalConfigs: [{ regionCode: 'US', price: USD }] }),
          id()
        ),
      () => google.updateBasePlanPrices.mockRejectedValue(refused()),
    ],
    [
      'DELETE /api/subscriptions/[id]',
      () => subscription.DELETE(req('/api/subscriptions/premium', 'DELETE', { basePlanId: 'monthly', regionCode: 'US' }), id()),
      () => google.deleteBasePlanRegionPrice.mockRejectedValue(refused()),
    ],
    [
      'GET /api/subscriptions/[id]/offers',
      () => offers.GET(req('/api/subscriptions/premium/offers'), id()),
      () => google.fetchSubscriptionOffers.mockRejectedValue(refused()),
    ],
    [
      'POST /api/subscriptions/[id]/offers/plan',
      () => offersPlan.POST(req('/api/subscriptions/premium/offers/plan', 'POST', { action: 'edit', basePlanId: 'monthly', offerId: 'winback', tags: ['promo'] }), id()),
      () => google.planOfferEdit.mockRejectedValue(refused()),
    ],
    [
      'POST /api/subscriptions/[id]/offers/apply',
      () => offersApply.POST(req('/api/subscriptions/premium/offers/apply', 'POST', { basePlanId: 'monthly', changeSet: playOfferPlan(), confirm: '0'.repeat(32) }), id()),
      () => google.verifyProduct.mockRejectedValue(refused()),
    ],
    [
      'GET /api/export (Google)',
      () => exportRoute.GET(req('/api/export?platform=google&type=subscription&id=premium&basePlanId=monthly')),
      () => google.getSubscription.mockRejectedValue(refused()),
    ],
  ];

  it.each(cases)('%s', async (_name, call, arrange) => {
    arrange();
    await expectStoreRefused(await call());
  });
});

it('GET /api/export (Apple) answers an Apple 401 with STORE_REFUSED_TOKEN', async () => {
  google.appleSubscription.mockRejectedValue(Object.assign(new Error('NOT_AUTHORIZED'), { status: 401 }));
  const res = await exportRoute.GET(
    req('/api/export?platform=apple&type=subscription&id=com.example.app.pro', 'GET', undefined, appleHeaders('com.example.app'))
  );
  await expectStoreRefused(res);
});

describe('401 responses are built only in src/middleware/auth.ts', () => {
  const ROOT = join(__dirname, '../../../..');
  const SCANNED = ['src/app', 'src/lib', 'src/middleware'];
  const ALLOWED = new Set(['src/middleware/auth.ts']);

  function sources(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) return name === '__tests__' ? [] : sources(full);
      return /\.tsx?$/.test(name) ? [full] : [];
    });
  }

  it('finds no literal status: 401 elsewhere', () => {
    const offenders = SCANNED.flatMap((dir) => sources(join(ROOT, dir)))
      .map((file) => relative(ROOT, file))
      .filter((file) => !ALLOWED.has(file))
      // src/lib/web builds browser-side 401s for apiFetch's own failures (no key, no storage)
      .filter((file) => !file.startsWith('src/lib/web/'))
      .filter((file) => /status:\s*401\b/.test(readFileSync(join(ROOT, file), 'utf8')));
    expect(offenders).toEqual([]);
  });
});
