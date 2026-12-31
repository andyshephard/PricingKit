import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { googleHeaders } from '@/app/api/__tests__/helpers';

vi.mock('@/lib/google-play/client', () => ({ googlePlayFetch: vi.fn() }));
import { googlePlayFetch } from '@/lib/google-play/client';
import { GET } from '../route';

const fetchMock = vi.mocked(googlePlayFetch);
beforeEach(() => {
  fetchMock.mockReset();
});

describe('GET /api/region-currencies', () => {
  it("answers each region's currency, Play's USD rate for it (USD 100 converted, tax taken out) and its tax factor", async () => {
    fetchMock.mockResolvedValue({
      regionVersion: { version: '2025/03' },
      convertedRegionPrices: {
        US: { regionCode: 'US', price: { currencyCode: 'USD', units: '100' } },
        DE: { regionCode: 'DE', price: { currencyCode: 'EUR', units: '110' }, taxAmount: { currencyCode: 'EUR', units: '18' } },
      },
    } as never);
    const res = await GET(new NextRequest('http://localhost/api/region-currencies', { headers: googleHeaders() }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      regionsVersion: '2025/03',
      currencies: { US: 'USD', DE: 'EUR' },
      usdRates: { US: { currency: 'USD', unitsPerUsd: 1 }, DE: { currency: 'EUR', unitsPerUsd: 0.92 } },
      // PRI-265: price over price before tax, only where Play reports the tax (US here reports none)
      taxFactors: { DE: 110 / 92 },
    });
  });
});
