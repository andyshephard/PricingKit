// World Bank household consumption PPP (PA.NUS.PRVT.PP) for the ppp-household
// strategy (PRI-260): the same client rules as GDP PPP (shared in-flight
// request, 24 h cache, 5-minute failure cache, forced refresh at most every 10
// minutes) with a cache of its own. fetch is stubbed: nothing leaves the process.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { getHouseholdPPPMultipliers, getPPPMultipliers, PPP_FAILURE_CACHE_MS, PPP_MIN_REFRESH_INTERVAL_MS, resetPPPCacheForTests } from '../ppp';
import { WORLD_BANK_HOUSEHOLD_FIGURE_CURRENCY, worldBankLiveFigures } from '../figure-currency';
import { HOUSEHOLD_PPP_INDEX } from '@/lib/pricing/indexes/ppp-household';
import { LOCAL_CURRENCIES } from '@/lib/pricing/indexes/ppp';
import { WORLD_BANK_TO_REGION } from '../regions';

const NOW = new Date('2030-06-01T00:00:00Z');
let fetchMock: ReturnType<typeof vi.fn>;
const householdBody = () =>
  new Response(JSON.stringify([{ page: 1 }, [
    { countryiso3code: 'USA', date: '2029', value: 1 },
    { countryiso3code: 'IND', date: '2029', value: 22 },
    { countryiso3code: 'LBR', date: '2029', value: 0.53 },
  ]]));

beforeEach(() => {
  resetPPPCacheForTests();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('getHouseholdPPPMultipliers', () => {
  it('asks the World Bank for PA.NUS.PRVT.PP and returns factors and years, US exactly 1', async () => {
    fetchMock.mockImplementation(async () => householdBody());
    const result = await getHouseholdPPPMultipliers();
    expect(String(fetchMock.mock.calls[0][0])).toContain('/indicator/PA.NUS.PRVT.PP?');
    expect(result).toMatchObject({ pppConversionFactors: { US: 1, IN: 22, LR: 0.53 }, years: { US: 2029, IN: 2029, LR: 2029 }, baseYear: 2029 });
  });

  it('concurrent callers share one request; the GDP measure has its own cache', async () => {
    fetchMock.mockImplementation(async () => householdBody());
    const results = await Promise.all([getHouseholdPPPMultipliers(), getHouseholdPPPMultipliers(), getHouseholdPPPMultipliers()]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(results[1]).toBe(results[0]);
    await getPPPMultipliers();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1][0])).toContain('/indicator/PA.NUS.PPP?');
  });

  it('caches 24 hours', async () => {
    fetchMock.mockImplementation(async () => householdBody());
    await getHouseholdPPPMultipliers();
    vi.setSystemTime(NOW.getTime() + 23 * 3600_000);
    await getHouseholdPPPMultipliers();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.setSystemTime(NOW.getTime() + 24 * 3600_000 + 1);
    await getHouseholdPPPMultipliers();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('remembers a failure for 5 minutes, then tries again', async () => {
    fetchMock.mockRejectedValue(new Error('down'));
    await expect(getHouseholdPPPMultipliers()).rejects.toThrow();
    const calls = fetchMock.mock.calls.length;
    await expect(getHouseholdPPPMultipliers()).rejects.toThrow();
    await expect(getHouseholdPPPMultipliers(true)).rejects.toThrow();
    expect(fetchMock.mock.calls.length).toBe(calls);
    vi.setSystemTime(NOW.getTime() + PPP_FAILURE_CACHE_MS + 1);
    fetchMock.mockImplementation(async () => householdBody());
    await expect(getHouseholdPPPMultipliers()).resolves.toMatchObject({ baseYear: 2029 });
  });

  it('honours a forced refresh at most once per 10 minutes', async () => {
    fetchMock.mockImplementation(async () => householdBody());
    await getHouseholdPPPMultipliers();
    for (let i = 0; i < 5; i++) await getHouseholdPPPMultipliers(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.setSystemTime(NOW.getTime() + PPP_MIN_REFRESH_INTERVAL_MS);
    await getHouseholdPPPMultipliers(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('household figure currencies', () => {
  const figures = worldBankLiveFigures(
    { US: 1, GB: 0.76, LR: 0.533, SO: 0.399, SL: 6.93, BG: 0.415, ZW: 0.029 },
    { US: 2025, GB: 2025, LR: 2025, SO: 2021, SL: 2025, BG: 2025, ZW: 2021 },
    WORLD_BANK_HOUSEHOLD_FIGURE_CURRENCY
  );

  it('names the currency of figures not in LOCAL_CURRENCIES: Liberia and Somalia in US dollars, never excluded', () => {
    expect(figures.LR).toEqual({ factor: 0.533, year: 2025, currency: 'USD' });
    expect(figures.SO).toEqual({ factor: 0.399, year: 2021, currency: 'USD' });
    expect(figures.SL).toEqual({ factor: 6.93, year: 2025, currency: 'SLE' });
    expect(figures.BG).toEqual({ factor: 0.415, year: 2025, currency: 'EUR' });
    expect(figures.GB).toEqual({ factor: 0.76, year: 2025 });
  });

  it('drops Zimbabwe (2021 units no rate matches): the static entry is used instead', () => {
    expect(figures.ZW).toBeUndefined();
    expect(HOUSEHOLD_PPP_INDEX.ZW).toMatchObject({ year: 2021 });
  });

  it('every listed currency is a real code (or null), and every mapped World Bank region has a currency', () => {
    for (const currency of Object.values(WORLD_BANK_HOUSEHOLD_FIGURE_CURRENCY)) {
      if (currency !== null) expect(currency).toMatch(/^[A-Z]{3}$/);
    }
    for (const region of new Set(Object.values(WORLD_BANK_TO_REGION))) {
      const named = Object.hasOwn(WORLD_BANK_HOUSEHOLD_FIGURE_CURRENCY, region);
      expect(named || Object.hasOwn(LOCAL_CURRENCIES, region), region).toBe(true);
    }
  });
});
