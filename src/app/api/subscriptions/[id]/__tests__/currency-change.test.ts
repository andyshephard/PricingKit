import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { googleHeaders } from '@/app/api/__tests__/helpers';

// No network: the Google Play client is mocked, the write helpers run for real
const googlePlayFetch = vi.fn();
vi.mock('@/lib/google-play/client', () => ({ googlePlayFetch: (...args: unknown[]) => googlePlayFetch(...args) }));

import { PATCH } from '../route';

// Play moved AR from ARS to USD; the base plan still stores ARS 9999
const subscription = {
  packageName: 'com.example.app',
  productId: 'premium',
  basePlans: [
    {
      basePlanId: 'monthly',
      regionalConfigs: [
        { regionCode: 'US', newSubscriberAvailability: true, price: { currencyCode: 'USD', units: '9' } },
        { regionCode: 'AR', newSubscriberAvailability: true, price: { currencyCode: 'ARS', units: '9999' } },
      ],
    },
  ],
};

function patch(regionalConfigs: unknown[]) {
  const request = new NextRequest('http://localhost/api/subscriptions/premium', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...googleHeaders() },
    body: JSON.stringify({ basePlanId: 'monthly', regionalConfigs }),
  });
  return PATCH(request, { params: Promise.resolve({ id: 'premium' }) });
}

beforeEach(() => {
  googlePlayFetch.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  googlePlayFetch.mockImplementation(async (_t: unknown, path: string, options: { method?: string; body?: unknown } = {}) => {
    if (path.endsWith('/pricing:convertRegionPrices')) {
      return {
        regionVersion: { version: '2025/03' },
        convertedRegionPrices: { US: { regionCode: 'US', price: { currencyCode: 'USD', units: '1' } }, AR: { regionCode: 'AR', price: { currencyCode: 'USD', units: '1' } } },
      };
    }
    if (options.method === 'PATCH') return options.body;
    return structuredClone(subscription);
  });
});

const patches = () => googlePlayFetch.mock.calls.filter((c) => (c[2] as { method?: string } | undefined)?.method === 'PATCH');

describe('PATCH /api/subscriptions/[id] after a region billing currency change', () => {
  it('refuses an edit of another region with 409 naming AR, sending nothing', async () => {
    const response = await patch([{ regionCode: 'US', price: { currencyCode: 'USD', units: '10' } }]);
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body).toMatchObject({ code: 'REGION_CURRENCY_CHANGED', regions: [{ region: 'AR', expected: 'USD', currency: 'ARS' }] });
    expect(body.error).toMatch(/AR: billing now in USD \(was ARS 9999\)/);
    expect(body.error).not.toMatch(/Invalid currency for region code/);
    expect(patches()).toHaveLength(0);
  });

  it('applies the edit when AR gets its USD price in it', async () => {
    const response = await patch([
      { regionCode: 'US', price: { currencyCode: 'USD', units: '10' } },
      { regionCode: 'AR', price: { currencyCode: 'USD', units: '4', nanos: 990000000 } },
    ]);
    expect(response.status).toBe(200);
    expect(patches()).toHaveLength(1);
  });
});
