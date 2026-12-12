// plan --workspace and parity --workspace hold only a planning view of each
// app's adapter: reads, verifyProduct and the two planners. Like plain
// `plan`, they can't reach apply(), applyMany() or applyOffer().
import { describe, it, expect, vi } from 'vitest';
import type { AppleAdapter } from '@/lib/adapters/apple';
import { planningView } from '../commands/workspace';

function fakeAdapter() {
  const product = { platform: 'apple', type: 'subscription', id: '1' } as const;
  const adapter = {
    fetchState: vi.fn(async () => ({ product })),
    resolvePricePoints: vi.fn(async () => ({})),
    fetchRegionsVersion: vi.fn(async () => 'v1'),
    verifyProduct: vi.fn(async () => undefined),
    planOffers: vi.fn(async () => ({ plan: 'offers' })),
    planOfferSync: vi.fn(async () => ({ plan: 'sync' })),
    apply: vi.fn(),
    applyMany: vi.fn(),
    applyOffer: vi.fn(),
    planOfferLifecycle: vi.fn(),
  };
  return { adapter, product };
}

describe('planningView', () => {
  it('exposes only reads, verifyProduct and the planners', () => {
    const { adapter } = fakeAdapter();
    const view = planningView(adapter as unknown as AppleAdapter);
    expect(Object.keys(view).sort()).toEqual(['fetchRegionsVersion', 'fetchState', 'planOfferSync', 'planOffers', 'resolvePricePoints', 'verifyProduct']);
    // @ts-expect-error a planning view has no write method
    expect(view.apply).toBeUndefined();
    // @ts-expect-error a planning view has no write method
    expect(view.applyOffer).toBeUndefined();
  });

  it('delegates each method to the adapter', async () => {
    const { adapter, product } = fakeAdapter();
    const view = planningView(adapter as unknown as AppleAdapter);
    await view.verifyProduct(product);
    await view.fetchState(product);
    await view.resolvePricePoints(product, {});
    await view.fetchRegionsVersion!();
    const rules = {} as Parameters<typeof view.planOfferSync>[0]['rules'];
    expect(await view.planOfferSync({ rules })).toEqual({ plan: 'sync' });
    expect(await view.planOffers({ app: { bundleId: 'com.example.app' }, offers: [] })).toEqual({ plan: 'offers' });
    expect(adapter.verifyProduct).toHaveBeenCalledWith(product);
    expect(adapter.fetchState).toHaveBeenCalledWith(product);
    expect(adapter.resolvePricePoints).toHaveBeenCalledOnce();
    expect(adapter.fetchRegionsVersion).toHaveBeenCalledOnce();
    expect(adapter.planOfferSync).toHaveBeenCalledWith({ rules });
    expect(adapter.planOffers).toHaveBeenCalledOnce();
    for (const write of [adapter.apply, adapter.applyMany, adapter.applyOffer, adapter.planOfferLifecycle]) expect(write).not.toHaveBeenCalled();
  });

  it('leaves out fetchRegionsVersion when the adapter has none', () => {
    const { adapter } = fakeAdapter();
    const { fetchRegionsVersion: _, ...apple } = adapter;
    expect('fetchRegionsVersion' in planningView(apple as unknown as AppleAdapter)).toBe(false);
  });
});
