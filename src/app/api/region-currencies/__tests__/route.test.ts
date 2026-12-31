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

  describe('?price=&region= (PRI-267, Store price column)', () => {
    const get = (query: string) => GET(new NextRequest(`http://localhost/api/region-currencies${query}`, { headers: googleHeaders() }));

    it("converts the base region's price once when Play gives the base region back unchanged (US, tax exclusive)", async () => {
      fetchMock.mockResolvedValue({
        convertedRegionPrices: {
          US: { regionCode: 'US', price: { currencyCode: 'USD', units: '4', nanos: 990000000 } },
          GB: { regionCode: 'GB', price: { currencyCode: 'GBP', units: '4', nanos: 990000000 }, taxAmount: { currencyCode: 'GBP', units: '0', nanos: 830000000 } },
        },
      } as never);
      const res = await get('?price=USD%204.99&region=US');
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [, path, options] = fetchMock.mock.calls[0] as unknown as [unknown, string, { method: string; body: unknown; budget: unknown }];
      expect(path).toBe('/androidpublisher/v3/applications/com.example.app/pricing:convertRegionPrices');
      expect(options.method).toBe('POST');
      expect(options.body).toEqual({ price: { currencyCode: 'USD', units: '4', nanos: 990000000 } });
      expect(options.budget).toBeDefined();
      expect(body.storePrices.store).toBe('google-play');
      expect(body.storePrices.anchor).toEqual({ territory: 'US', currency: 'USD', price: '4.99' });
      expect(body.storePrices.prices).toEqual({
        US: { currency: 'USD', price: '4.99' },
        GB: { currency: 'GBP', price: '4.99', tax: '0.83' },
      });
    });

    it("sends a second conversion, scaled by stored / converted, when Play adds tax to a tax-inclusive base region (GB): two requests at most", async () => {
      fetchMock
        .mockResolvedValueOnce({
          convertedRegionPrices: { GB: { regionCode: 'GB', price: { currencyCode: 'GBP', units: '5', nanos: 990000000 } } },
        } as never)
        .mockResolvedValueOnce({
          convertedRegionPrices: {
            GB: { regionCode: 'GB', price: { currencyCode: 'GBP', units: '4', nanos: 990000000 } },
            US: { regionCode: 'US', price: { currencyCode: 'USD', units: '5', nanos: 490000000 } },
          },
        } as never);
      const body = await (await get('?price=GBP+4.99&region=GB')).json();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      // 4.99 x 4.99 / 5.99 = 4.156944908180..., to nanos
      expect((fetchMock.mock.calls[1][2] as { body: unknown }).body).toEqual({ price: { currencyCode: 'GBP', units: '4', nanos: 156944908 } });
      expect(body.storePrices.prices).toEqual({ GB: { currency: 'GBP', price: '4.99' }, US: { currency: 'USD', price: '5.49' } });
    });

    it('no figure for the base region, or another currency for it, is a reason, never a guessed table', async () => {
      fetchMock.mockResolvedValueOnce({ convertedRegionPrices: { US: { regionCode: 'US', price: { currencyCode: 'USD', units: '1' } } } } as never);
      expect(await (await get('?price=GBP%204.99&region=GB')).json()).toEqual({ storePrices: null, reason: "Google Play's conversion has no price for GB" });
      fetchMock.mockResolvedValueOnce({ convertedRegionPrices: { AR: { regionCode: 'AR', price: { currencyCode: 'USD', units: '1' } } } } as never);
      expect(await (await get('?price=ARS%209999&region=AR')).json()).toEqual({ storePrices: null, reason: 'Google Play bills AR in USD, not ARS' });
    });

    it('both parameters, a currency code and a plain decimal; nothing is sent otherwise', async () => {
      for (const query of ['?price=USD%204.99', '?region=US', '?price=4.99&region=US', '?price=usd%204.99&region=US', '?price=USD%20-1&region=US', '?price=USD%204.99&region=USA', '?price=USD%201.0000000001&region=US']) {
        expect((await get(query)).status).toBe(400);
      }
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('a store 401 is STORE_REFUSED_TOKEN', async () => {
      fetchMock.mockRejectedValue(Object.assign(new Error('refused'), { status: 401 }));
      const res = await get('?price=USD%204.99&region=US');
      expect(res.status).toBe(401);
      expect((await res.json()).code).toBe('STORE_REFUSED_TOKEN');
    });
  });
});
