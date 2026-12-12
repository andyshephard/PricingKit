// /api/ppp: the live PPP source order (IMF WEO -> World Bank -> static), data
// years, the stale-PPP policy (cap or inflate by CPI) and freshness metadata.
// The IMF, World Bank and exchange-rate clients are mocked.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
const getExchangeRates = vi.fn();
vi.mock('@/lib/exchange-rates/client', () => ({ getExchangeRates: (...a: unknown[]) => getExchangeRates(...a) }));
const getPPPMultipliers = vi.fn();
const getCpiSeries = vi.fn();
vi.mock('@/lib/world-bank/ppp', () => ({
  getPPPMultipliers: (...a: unknown[]) => getPPPMultipliers(...a),
  getCpiSeries: (...a: unknown[]) => getCpiSeries(...a),
}));

const getImfPpp = vi.fn();
vi.mock('@/lib/imf/client', () => ({ getImfPpp: (...a: unknown[]) => getImfPpp(...a) }));

import { GET } from '../route';

const NOW = new Date('2030-06-01T00:00:00Z');
type Body = { success: boolean; data: Record<string, { pppMultiplier: number; marketExchangeRate?: number; source: string; pppYear?: number; pppStale?: boolean }>; metadata: Record<string, unknown> & { freshness: Array<{ id: string; stale: boolean; asOf?: string }> } };
const get = async (query = '') => {
  const res = await GET(new Request(`http://localhost/api/ppp${query}`));
  return { status: res.status, body: (await res.json()) as Body };
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  getExchangeRates.mockReset().mockResolvedValue({ base: 'USD', rates: { USD: 1, GBP: 0.8, INR: 80 }, timestamp: Date.parse('2030-05-31T12:00:00Z') / 1000, fetchedAt: NOW.toISOString() });
  getPPPMultipliers.mockReset().mockResolvedValue({
    multipliers: { US: 1, GB: 1, IN: 0.5 },
    pppConversionFactors: { US: 1, GB: 0.7, IN: 20 },
    years: { US: 2029, GB: 2029, IN: 2020 },
    baseYear: 2029,
    fetchedAt: NOW,
  });
  // The IMF is down unless a test says otherwise: World Bank alone, as before PRI-164
  getImfPpp.mockReset().mockRejectedValue(new Error('IMF down'));
  getCpiSeries.mockReset().mockResolvedValue({ IN: { 2020: 100, 2029: 150 }, US: { 2020: 100, 2029: 110 } });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('GET /api/ppp staleness and freshness', () => {
  it('cap (default): a country whose PPP data is older than 3 years uses the static index, flagged', async () => {
    const { body } = await get();
    expect(body.data.GB).toMatchObject({ source: 'world-bank', pppYear: 2029 });
    expect(body.data.GB.pppStale).toBeUndefined();
    expect(body.data.IN).toMatchObject({ source: 'static', pppYear: 2020, pppStale: true });
    expect(body.metadata.pppStaleness).toEqual({ mode: 'cap', maxAgeYears: 3, regions: [{ region: 'IN', year: 2020, action: 'static' }] });
    expect(getCpiSeries).not.toHaveBeenCalled();
    expect(body.metadata.exchangeRatesAsOf).toBe('2030-05-31T12:00:00.000Z');
    expect(body.metadata.freshness.map((f) => `${f.id}:${f.stale}`)).toEqual(['ppp:false', 'bigmac:true', 'netflix:true', 'exchangeRates:false', 'appleTiers:true']);
  });

  it('passes the real PPP multiplier through as it is, outside 0.1 to 2.0 too (no clamp, PRI-26)', async () => {
    getPPPMultipliers.mockResolvedValue({
      multipliers: { US: 1, GB: 1, IN: 1 },
      // GB 4 / 0.8 = 5; IN 0.8 / 80 = 0.01
      pppConversionFactors: { US: 1, GB: 4, IN: 0.8 },
      years: { US: 2029, GB: 2029, IN: 2029 },
      baseYear: 2029,
      fetchedAt: NOW,
    });
    const { body } = await get();
    expect(body.data.GB.pppMultiplier).toBeCloseTo(5, 9);
    expect(body.data.IN.pppMultiplier).toBeCloseTo(0.01, 9);
  });

  it('inflate: the old factor is carried forward by CPI relative to the US', async () => {
    const { body } = await get('?pppStale=inflate');
    expect(getCpiSeries).toHaveBeenCalledWith(2020, NOW);
    // 20 x (150/100) / (110/100) / 80 INR per USD
    expect(body.data.IN.pppMultiplier).toBeCloseTo((20 * 1.5) / 1.1 / 80, 6);
    expect(body.data.IN).toMatchObject({ source: 'world-bank', pppStale: true, pppYear: 2020 });
    expect(body.metadata.pppStaleness).toMatchObject({ mode: 'inflate', regions: [{ region: 'IN', year: 2020, action: 'inflated', factorRatio: expect.closeTo(1.5 / 1.1, 6) }] });
  });

  it('inflate without CPI data falls back to the static index and says so; a larger maxAge keeps live data', async () => {
    getCpiSeries.mockRejectedValue(new Error('down'));
    const { body } = await get('?pppStale=inflate');
    expect(body.data.IN).toMatchObject({ source: 'static', pppStale: true });
    expect(body.metadata.pppStaleness).toMatchObject({ error: expect.stringMatching(/CPI data unavailable/) });
    const relaxed = await get('?pppMaxAge=20');
    expect(relaxed.body.data.IN).toMatchObject({ source: 'world-bank', pppYear: 2020 });
  });

  it('refuses an unknown policy; the static fallback carries freshness too', async () => {
    expect((await get('?pppStale=sometimes')).status).toBe(400);
    expect((await get('?pppMaxAge=-1')).status).toBe(400);
    getPPPMultipliers.mockRejectedValue(new Error('down'));
    const { body } = await get();
    expect(body.metadata.fallback).toBe(true);
    expect(body.metadata.freshness[0]).toMatchObject({ id: 'ppp', asOf: '2024-12-31' });
  });
});

describe('GET /api/ppp live source order (IMF WEO -> World Bank -> static)', () => {
  const imf = (figures: Record<string, { factor: number; year: number }>) => ({
    source: 'imf-weo',
    figures: { US: { factor: 1, year: 2030 }, ...figures },
    edition: 'World Economic Outlook (April 2030)',
    lastModified: '2030-04-15',
    fetchedAt: NOW.toISOString(),
  });

  it('uses the IMF figure first, World Bank for a country missing from the IMF, static for neither', async () => {
    getImfPpp.mockResolvedValue(imf({ GB: { factor: 0.72, year: 2030 } }));
    getPPPMultipliers.mockResolvedValue({
      multipliers: { US: 1, GB: 1, IN: 0.05 },
      pppConversionFactors: { US: 1, GB: 0.7, IN: 20 },
      years: { US: 2029, GB: 2029, IN: 2029 },
      baseYear: 2029,
      fetchedAt: NOW,
    });
    const { body } = await get();
    expect(body.data.GB).toMatchObject({ source: 'imf-weo', pppYear: 2030 });
    expect(body.data.GB.pppMultiplier).toBeCloseTo(0.72 / 0.8, 9);
    expect(body.data.IN).toMatchObject({ source: 'world-bank', pppYear: 2029 });
    expect(body.data.IN.pppMultiplier).toBeCloseTo(20 / 80, 9);
    expect(body.data.DE).toMatchObject({ source: 'static' });
    expect(body.data.DE.pppYear).toBeUndefined();
    expect(body.metadata).toMatchObject({
      baseYear: 2030,
      imfRegions: 2,
      worldBankRegions: 1,
      pppSources: [
        { source: 'imf-weo', edition: 'World Economic Outlook (April 2030)', lastModified: '2030-04-15', regions: 2 },
        { source: 'world-bank', baseYear: 2029, regions: 1 },
      ],
    });
    expect(body.metadata.freshness.map((f) => `${f.id}:${f.asOf}:${f.stale}`).slice(0, 2)).toEqual(['pppImf:2030-04-15:false', 'ppp:2029-12-31:false']);
    expect(getImfPpp).toHaveBeenCalledWith(false);
  });

  it("divides a figure in another currency by that currency's rate (IMF: Somalia in US dollars)", async () => {
    getExchangeRates.mockResolvedValue({ base: 'USD', rates: { USD: 1, GBP: 0.8, INR: 80, SOS: 571 }, timestamp: Date.parse('2030-05-31T12:00:00Z') / 1000, fetchedAt: NOW.toISOString() });
    getImfPpp.mockResolvedValue(imf({ SO: { factor: 0.43, year: 2030, currency: 'USD' } as { factor: number; year: number } }));
    const { body } = await get();
    expect(body.data.SO).toMatchObject({ source: 'imf-weo', pppMultiplier: 0.43, marketExchangeRate: 1 });
  });

  it('a live figure with no exchange rate for its currency keeps the static entry, never 1 / factor', async () => {
    // FJD is not in the mocked rates
    getImfPpp.mockResolvedValue(imf({ FJ: { factor: 1.2, year: 2030 }, GB: { factor: 0.72, year: 2030 } }));
    const { body } = await get();
    expect(body.data.FJ).toMatchObject({ source: 'static', pppMultiplier: 0.43 });
    expect(body.data.FJ.pppYear).toBeUndefined();
    expect(body.data.GB).toMatchObject({ source: 'imf-weo' });
    expect(body.metadata).toMatchObject({ imfRegions: 2 });
  });

  it('applies the stale policy to the IMF figure by its own year', async () => {
    getImfPpp.mockResolvedValue(imf({ IN: { factor: 20, year: 2020 } }));
    const capped = await get();
    expect(capped.body.data.IN).toMatchObject({ source: 'static', pppYear: 2020, pppStale: true });
    const inflated = await get('?pppStale=inflate');
    expect(inflated.body.data.IN).toMatchObject({ source: 'imf-weo', pppYear: 2020, pppStale: true });
    expect(inflated.body.data.IN.pppMultiplier).toBeCloseTo((20 * 1.5) / 1.1 / 80, 6);
  });

  it('IMF alone when World Bank fails; the static fallback only when both fail', async () => {
    getImfPpp.mockResolvedValue(imf({ GB: { factor: 0.72, year: 2030 } }));
    getPPPMultipliers.mockRejectedValue(new Error('World Bank down'));
    const imfOnly = await get();
    expect(imfOnly.body.data.GB).toMatchObject({ source: 'imf-weo' });
    expect(imfOnly.body.data.IN).toMatchObject({ source: 'static' });
    expect(imfOnly.body.metadata.fallback).toBeUndefined();
    expect(imfOnly.body.metadata.freshness.map((f) => f.id).slice(0, 2)).toEqual(['pppImf', 'ppp']);

    getImfPpp.mockRejectedValue(new Error('IMF down'));
    const neither = await get();
    expect(neither.body.metadata).toMatchObject({ fallback: true, imfRegions: 0, worldBankRegions: 0 });
  });

  it('passes a forced refresh to both PPP sources', async () => {
    getImfPpp.mockResolvedValue(imf({}));
    const header = { 'X-PK-Google-Token': 'ya29.' + 'a'.repeat(40) };
    expect((await GET(new Request('http://localhost/api/ppp?refresh=true', { headers: header }))).status).toBe(200);
    expect(getImfPpp).toHaveBeenCalledWith(true);
    expect(getPPPMultipliers).toHaveBeenCalledWith(true);
  });
});
