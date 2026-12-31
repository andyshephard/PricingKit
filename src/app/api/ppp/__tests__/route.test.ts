// /api/ppp: the live PPP source order (IMF WEO -> World Bank -> static), data
// years, the stale-PPP policy (cap or inflate by CPI) and freshness metadata.
// The IMF, World Bank and exchange-rate clients are mocked.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
const getExchangeRates = vi.fn();
vi.mock('@/lib/exchange-rates/client', () => ({ getExchangeRates: (...a: unknown[]) => getExchangeRates(...a) }));
const getPPPMultipliers = vi.fn();
const getCpiSeries = vi.fn();
const getHouseholdPPPMultipliers = vi.fn();
vi.mock('@/lib/world-bank/ppp', () => ({
  getPPPMultipliers: (...a: unknown[]) => getPPPMultipliers(...a),
  getHouseholdPPPMultipliers: (...a: unknown[]) => getHouseholdPPPMultipliers(...a),
  getCpiSeries: (...a: unknown[]) => getCpiSeries(...a),
}));

const getImfPpp = vi.fn();
vi.mock('@/lib/imf/client', () => ({ getImfPpp: (...a: unknown[]) => getImfPpp(...a) }));

import { GET } from '../route';
import { PRICING_INDEX } from '@/lib/pricing/indexes/ppp';
import { parseImfPppex } from '@/lib/imf/pppex';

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
    pppConversionFactors: { US: 1, GB: 0.7, IN: 20 },
    years: { US: 2029, GB: 2029, IN: 2020 },
    baseYear: 2029,
    fetchedAt: NOW,
  });
  // The IMF is down unless a test says otherwise: World Bank alone, as before PRI-164
  getImfPpp.mockReset().mockRejectedValue(new Error('IMF down'));
  // Household PPP is down unless a test says otherwise (the static household index is used)
  getHouseholdPPPMultipliers.mockReset().mockRejectedValue(new Error('World Bank household down'));
  getCpiSeries.mockReset().mockResolvedValue({ IN: { 2020: 100, 2029: 150 }, US: { 2020: 100, 2029: 110 } });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('GET /api/ppp staleness and freshness', () => {
  it('cap (default): a country whose PPP data is older than 3 years keeps its stale figure, flagged (no skips, PRI-211)', async () => {
    const { body } = await get();
    expect(body.data.GB).toMatchObject({ source: 'world-bank', pppYear: 2029 });
    expect(body.data.GB.pppStale).toBeUndefined();
    // 20 INR per international $ / 80 INR per USD, not inflated
    expect(body.data.IN).toMatchObject({ source: 'world-bank', pppYear: 2020, pppStale: true, pppConversionFactor: 20 });
    expect(body.data.IN.pppMultiplier).toBeCloseTo(20 / 80, 9);
    expect(body.metadata.pppStaleness).toEqual({ mode: 'cap', maxAgeYears: 3, regions: [{ region: 'IN', year: 2020, action: 'used' }] });
    expect(getCpiSeries).not.toHaveBeenCalled();
    expect(body.metadata.exchangeRatesAsOf).toBe('2030-05-31T12:00:00.000Z');
    expect(body.metadata.freshness.map((f) => `${f.id}:${f.stale}`)).toEqual(['ppp:false', 'pppHousehold:true', 'bigmac:true', 'netflix:true', 'exchangeRates:false', 'appleTiers:true']);
  });

  it('passes the real PPP multiplier through as it is, outside 0.1 to 2.0 too (no clamp, PRI-26)', async () => {
    getPPPMultipliers.mockResolvedValue({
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

  it('inflate without CPI data uses the stale figure as it is and says so; a larger maxAge keeps live data', async () => {
    getCpiSeries.mockRejectedValue(new Error('down'));
    const { body } = await get('?pppStale=inflate');
    expect(body.data.IN).toMatchObject({ source: 'world-bank', pppStale: true, pppConversionFactor: 20 });
    expect(body.metadata.pppStaleness).toMatchObject({ regions: [{ region: 'IN', year: 2020, action: 'used' }], error: expect.stringMatching(/CPI data unavailable/) });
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

  it('a World Bank factor with no exchange rate keeps the static entry, never 1 / factor (PRI-168)', async () => {
    // KWD is not in the mocked rates
    getPPPMultipliers.mockResolvedValue({
      pppConversionFactors: { US: 1, GB: 0.7, KW: 0.19 },
      years: { US: 2029, GB: 2029, KW: 2029 },
      baseYear: 2029,
      fetchedAt: NOW,
    });
    const { body } = await get();
    expect(body.data.KW).toMatchObject({ source: 'static', pppMultiplier: PRICING_INDEX.KW.pppMultiplier });
    expect(body.data.KW.pppYear).toBeUndefined();
    expect(body.data.KW).not.toHaveProperty('pppConversionFactor');
    expect(body.metadata).toMatchObject({ worldBankRegions: 2 });
  });

  describe('World Bank figures in another currency than LOCAL_CURRENCIES (PRI-171)', () => {
    // World Bank PA.NUS.PPP, most recent values (2025), read 2026-12-12
    const worldBank = {
      pppConversionFactors: { US: 1, LR: 0.462, SL: 5.159, ZW: 14.85, BG: 0.4057, SO: 12115.9, VE: 2.68e-11 },
      years: { US: 2029, LR: 2029, SL: 2029, ZW: 2029, BG: 2029, SO: 2029, VE: 2029 },
      baseYear: 2029,
      fetchedAt: NOW,
    };
    // Both the old and the current units have a rate, so dividing by the wrong one would show
    const rates = { USD: 1, LRD: 191, SLE: 22.66, SLL: 20969.5, ZWG: 26.6, ZWL: 322, EUR: 0.887, BGN: 1.735, SOS: 571, VES: 50 };

    it('divides each by the rate of the currency it is in', async () => {
      getPPPMultipliers.mockResolvedValue(worldBank);
      getExchangeRates.mockResolvedValue({ base: 'USD', rates, timestamp: Date.parse('2030-05-31T12:00:00Z') / 1000, fetchedAt: NOW.toISOString() });
      const { body } = await get();
      expect(body.data.LR).toMatchObject({ source: 'world-bank', marketExchangeRate: 1 });
      expect(body.data.LR.pppMultiplier).toBeCloseTo(0.462, 9);
      expect(body.data.SL).toMatchObject({ source: 'world-bank', marketExchangeRate: 22.66 });
      expect(body.data.SL.pppMultiplier).toBeCloseTo(5.159 / 22.66, 9);
      expect(body.data.ZW).toMatchObject({ source: 'world-bank', marketExchangeRate: 26.6 });
      expect(body.data.ZW.pppMultiplier).toBeCloseTo(14.85 / 26.6, 9);
      expect(body.data.BG).toMatchObject({ source: 'world-bank', marketExchangeRate: 0.887 });
      expect(body.data.BG.pppMultiplier).toBeCloseTo(0.4057 / 0.887, 9);
    });

    it('keeps the static entry for Somalia and Venezuela (no rate matches the figure)', async () => {
      getPPPMultipliers.mockResolvedValue(worldBank);
      getExchangeRates.mockResolvedValue({ base: 'USD', rates, timestamp: Date.parse('2030-05-31T12:00:00Z') / 1000, fetchedAt: NOW.toISOString() });
      const { body } = await get();
      expect(body.data.SO).toMatchObject({ source: 'static', pppMultiplier: PRICING_INDEX.SO.pppMultiplier });
      expect(body.data.VE).toBeUndefined();
    });

    it('keeps the static entry when the figure currency has no rate (ZWG missing)', async () => {
      getPPPMultipliers.mockResolvedValue(worldBank);
      const { ZWG: _omit, ...withoutZwg } = rates;
      getExchangeRates.mockResolvedValue({ base: 'USD', rates: withoutZwg, timestamp: Date.parse('2030-05-31T12:00:00Z') / 1000, fetchedAt: NOW.toISOString() });
      const { body } = await get();
      expect(body.data.ZW).toMatchObject({ source: 'static', pppMultiplier: PRICING_INDEX.ZW.pppMultiplier });
    });

    it('IMF Sierra Leone (old leones) is rescaled and divided by SLE, not the SLL rate', async () => {
      getPPPMultipliers.mockResolvedValue(worldBank);
      getExchangeRates.mockResolvedValue({ base: 'USD', rates, timestamp: Date.parse('2030-05-31T12:00:00Z') / 1000, fetchedAt: NOW.toISOString() });
      getImfPpp.mockResolvedValue({ ...parseImfPppex({ values: { PPPEX: { USA: { 2030: 1 }, SLE: { 2030: 5616 }, ZWE: { 2030: 11.5 } } } }, NOW) });
      const { body } = await get();
      expect(body.data.SL).toMatchObject({ source: 'imf-weo', marketExchangeRate: 22.66 });
      expect(body.data.SL.pppMultiplier).toBeCloseTo(5.616 / 22.66, 9);
      expect(body.data.ZW).toMatchObject({ source: 'imf-weo', marketExchangeRate: 26.6 });
    });
  });

  it('applies the stale policy to the IMF figure by its own year', async () => {
    getImfPpp.mockResolvedValue(imf({ IN: { factor: 20, year: 2020 } }));
    const capped = await get();
    expect(capped.body.data.IN).toMatchObject({ source: 'imf-weo', pppYear: 2020, pppStale: true });
    expect(capped.body.data.IN.pppMultiplier).toBeCloseTo(20 / 80, 9);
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

describe('GET /api/ppp household consumption PPP (ppp-household, PRI-260)', () => {
  type Household = { pppMultiplier: number; pppConversionFactor?: number; marketExchangeRate?: number; source: string; pppYear?: number; pppStale?: boolean };
  const householdOf = (body: Body, region: string) => (body.data[region] as unknown as { household?: Household }).household;
  const live = (factors: Record<string, number>, years: Record<string, number>) => ({ pppConversionFactors: factors, years, baseYear: 2029, fetchedAt: NOW });

  it('divides each live World Bank household figure by its own currency (Liberia and Somalia in US dollars), beside the GDP measure', async () => {
    getHouseholdPPPMultipliers.mockResolvedValue(live({ US: 1, GB: 0.76, IN: 22, LR: 0.53, SO: 0.4, ZW: 0.029 }, { US: 2029, GB: 2029, IN: 2029, LR: 2029, SO: 2029, ZW: 2029 }));
    const { body } = await get();
    expect(householdOf(body, 'GB')).toMatchObject({ source: 'world-bank', pppConversionFactor: 0.76, marketExchangeRate: 0.8, pppYear: 2029 });
    expect(householdOf(body, 'GB')!.pppMultiplier).toBeCloseTo(0.76 / 0.8, 9);
    expect(householdOf(body, 'IN')!.pppMultiplier).toBeCloseTo(22 / 80, 9);
    // Converted from US dollars, never excluded (PR #13 left Liberia out)
    expect(householdOf(body, 'LR')).toMatchObject({ source: 'world-bank', marketExchangeRate: 1, pppMultiplier: 0.53 });
    expect(householdOf(body, 'SO')).toMatchObject({ source: 'world-bank', marketExchangeRate: 1, pppMultiplier: 0.4 });
    // Zimbabwe's figure matches no rate: the static household entry (its own 2021 year, stale in 2030)
    expect(householdOf(body, 'ZW')).toMatchObject({ source: 'static', pppYear: 2021, pppStale: true });
    // The GDP measure is untouched
    expect(body.data.GB).toMatchObject({ source: 'world-bank', pppConversionFactor: 0.7 });
    expect(body.metadata.householdPpp).toMatchObject({ source: 'world-bank', indicator: 'PA.NUS.PRVT.PP', baseYear: 2029 });
    expect(body.metadata.freshness.find((f) => f.id === 'pppHousehold')).toMatchObject({ asOf: '2029-12-31', stale: false });
  });

  it('keeps the static household entry for a region whose live figure has no exchange rate', async () => {
    getHouseholdPPPMultipliers.mockResolvedValue(live({ US: 1, DE: 0.7 }, { US: 2029, DE: 2029 }));
    const { body } = await get();
    // No EUR rate in this response: DE keeps the static household index entry
    expect(householdOf(body, 'DE')).toMatchObject({ source: 'static', pppYear: 2025 });
  });

  it('when World Bank household PPP is down: the static household index with each entry year, flagged by the stale policy', async () => {
    const { body } = await get();
    expect(householdOf(body, 'GB')).toMatchObject({ source: 'static', pppYear: 2025, pppStale: true });
    expect(householdOf(body, 'US')).toMatchObject({ source: 'static', pppMultiplier: 1 });
    expect(householdOf(body, 'US')!.pppStale).toBeUndefined();
    expect(body.metadata.householdPpp).toMatchObject({ error: expect.stringContaining('static snapshot'), worldBankRegions: 0 });
    expect(body.metadata.freshness.find((f) => f.id === 'pppHousehold')).toMatchObject({ asOf: '2025-12-31', stale: true });
  });

  it('applies the stale policy to household figures: inflate carries an old one forward by CPI relative to the US', async () => {
    getHouseholdPPPMultipliers.mockResolvedValue(live({ US: 1, IN: 22 }, { US: 2029, IN: 2020 }));
    const capped = await get();
    expect(householdOf(capped.body, 'IN')).toMatchObject({ source: 'world-bank', pppYear: 2020, pppStale: true, pppConversionFactor: 22 });
    const inflated = await get('?pppStale=inflate');
    expect(householdOf(inflated.body, 'IN')!.pppMultiplier).toBeCloseTo((22 * 1.5) / 1.1 / 80, 6);
    expect(inflated.body.metadata.householdPpp).toMatchObject({ staleRegions: expect.arrayContaining([{ region: 'IN', year: 2020, action: 'inflated', factorRatio: expect.any(Number) }]) });
  });

  it('inflate never scales a static household entry (a ratio from its data year): flagged stale and used as it is (PRI-271)', async () => {
    // Household down: every household entry is static. Even with CPI that would inflate GB 100x,
    // GB keeps its static ratio, flagged, listed as used
    getCpiSeries.mockResolvedValue({ GB: { 2025: 100, 2029: 10000 }, IN: { 2020: 100, 2029: 150 }, US: { 2020: 100, 2025: 100, 2029: 100 } });
    const { HOUSEHOLD_PPP_INDEX } = await import('@/lib/pricing/indexes/ppp-household');
    const { body } = await get('?pppStale=inflate');
    expect(householdOf(body, 'GB')).toMatchObject({ source: 'static', pppYear: 2025, pppStale: true });
    expect(householdOf(body, 'GB')!.pppMultiplier).toBe(HOUSEHOLD_PPP_INDEX.GB.pppMultiplier);
    expect(body.metadata.householdPpp).toMatchObject({ staleRegions: expect.arrayContaining([{ region: 'GB', year: 2025, action: 'used' }]) });
    expect((body.metadata.householdPpp as { staleRegions: Array<{ action: string }> }).staleRegions.every((r) => r.action === 'used')).toBe(true);
    // CPI is fetched for the GDP figure (IN 2020) only, from that year
    expect(getCpiSeries).toHaveBeenCalledWith(2020, NOW);
  });

  it('inflate with only static household entries stale: no CPI request at all', async () => {
    getPPPMultipliers.mockResolvedValue(live({ US: 1, GB: 0.7, IN: 20 }, { US: 2029, GB: 2029, IN: 2029 }));
    const { body } = await get('?pppStale=inflate');
    expect(getCpiSeries).not.toHaveBeenCalled();
    expect(householdOf(body, 'GB')).toMatchObject({ source: 'static', pppStale: true });
    expect(body.metadata.pppStaleness).not.toHaveProperty('error');
    expect(body.metadata.householdPpp).not.toHaveProperty('cpiError');
  });

  it('a CPI failure is reported only on the block that had a stale figure to inflate (PRI-271)', async () => {
    getCpiSeries.mockRejectedValue(new Error('down'));
    // Every GDP figure fresh, a household live figure stale: the error is household's only
    getPPPMultipliers.mockResolvedValue(live({ US: 1, GB: 0.7, IN: 20 }, { US: 2029, GB: 2029, IN: 2029 }));
    getHouseholdPPPMultipliers.mockResolvedValue(live({ US: 1, IN: 22 }, { US: 2029, IN: 2020 }));
    const householdOnly = await get('?pppStale=inflate');
    expect(householdOnly.body.metadata.pppStaleness).not.toHaveProperty('error');
    expect(householdOnly.body.metadata.householdPpp).toMatchObject({ cpiError: expect.stringMatching(/CPI data unavailable/) });

    // A stale GDP figure, every household live figure fresh: the error is GDP's only
    getPPPMultipliers.mockResolvedValue(live({ US: 1, GB: 0.7, IN: 20 }, { US: 2029, GB: 2029, IN: 2020 }));
    getHouseholdPPPMultipliers.mockResolvedValue(live({ US: 1, IN: 22 }, { US: 2029, IN: 2029 }));
    const gdpOnly = await get('?pppStale=inflate');
    expect(gdpOnly.body.metadata.pppStaleness).toMatchObject({ error: expect.stringMatching(/CPI data unavailable/) });
    expect(gdpOnly.body.metadata.householdPpp).not.toHaveProperty('cpiError');
  });

  it('still answers household PPP when both GDP sources fail, and passes a forced refresh to it', async () => {
    getPPPMultipliers.mockRejectedValue(new Error('World Bank down'));
    getHouseholdPPPMultipliers.mockResolvedValue(live({ US: 1, GB: 0.76 }, { US: 2029, GB: 2029 }));
    const { body } = await get();
    expect(body.metadata.fallback).toBe(true);
    expect(householdOf(body, 'GB')).toMatchObject({ source: 'world-bank' });

    getImfPpp.mockResolvedValue({ figures: {}, fetchedAt: NOW.toISOString() });
    const header = { 'X-PK-Google-Token': 'ya29.' + 'a'.repeat(40) };
    expect((await GET(new Request('http://localhost/api/ppp?refresh=true', { headers: header }))).status).toBe(200);
    expect(getHouseholdPPPMultipliers).toHaveBeenCalledWith(true);
  });
});
