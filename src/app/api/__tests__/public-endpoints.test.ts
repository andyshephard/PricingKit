import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { appleHeaders, googleHeaders, testAppleToken } from './helpers';

const getExchangeRatesMock = vi.fn();
vi.mock('@/lib/exchange-rates/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/exchange-rates/client')>();
  return {
    ...actual,
    getExchangeRates: (...args: unknown[]) => getExchangeRatesMock(...args),
  };
});

const getPPPMultipliersMock = vi.fn();
const getHouseholdPPPMultipliersMock = vi.fn((..._args: unknown[]) => Promise.reject(new Error('World Bank down')));
vi.mock('@/lib/world-bank/ppp', () => ({
  getPPPMultipliers: (...args: unknown[]) => getPPPMultipliersMock(...args),
  getHouseholdPPPMultipliers: (...args: unknown[]) => getHouseholdPPPMultipliersMock(...args),
}));

const getImfPppMock = vi.fn();
vi.mock('@/lib/imf/client', () => ({
  getImfPpp: (...args: unknown[]) => getImfPppMock(...args),
}));

import { GET as settingsGET } from '../settings/exchange-rates/route';
import { GET as exchangeRatesGET } from '../exchange-rates/route';
import { GET as pppGET } from '../ppp/route';

const ENV_KEY = 'abcdef0123456789operatorkey9876';

const RATES = {
  base: 'USD',
  rates: { USD: 1, EUR: 0.9 },
  timestamp: 0,
  fetchedAt: new Date().toISOString(),
};

describe('public data endpoints', () => {
  beforeEach(() => {
    getExchangeRatesMock.mockReset().mockResolvedValue(RATES);
    getPPPMultipliersMock.mockReset().mockRejectedValue(new Error('World Bank down: internal detail'));
    getImfPppMock.mockReset().mockRejectedValue(new Error('IMF down: internal detail'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  describe('GET /api/settings/exchange-rates', () => {
    it('never returns any part of the operator env key', async () => {
      vi.stubEnv('OPEN_EXCHANGE_RATES_APP_ID', ENV_KEY);
      const res = await settingsGET();
      const body = await res.json();
      const text = JSON.stringify(body);

      expect(body).toMatchObject({ success: true, hasKey: true, configured: true, source: 'environment' });
      expect(body.apiKey).toBeUndefined();
      expect(text).not.toContain(ENV_KEY.slice(0, 4));
      expect(text).not.toContain(ENV_KEY.slice(-4));
    });

    it('reports none when no key is configured', async () => {
      vi.stubEnv('OPEN_EXCHANGE_RATES_APP_ID', '');
      const body = await (await settingsGET()).json();
      expect(body).toMatchObject({ success: true, hasKey: false, source: 'none' });
    });
  });

  describe('?refresh=true', () => {
    it('GET /api/exchange-rates takes nothing from the request: no refresh, no key', async () => {
      const key = '0123456789abcdef0123456789abcdef';
      for (const url of ['http://localhost/api/exchange-rates', 'http://localhost/api/exchange-rates?refresh=true']) {
        for (const headers of [{}, { ...googleHeaders(null), 'x-pk-oer-key': key }]) {
          const res = await exchangeRatesGET(new Request(url, { headers }));
          expect(res.status).toBe(200);
        }
      }
      expect(getExchangeRatesMock).toHaveBeenCalledTimes(4);
      for (const call of getExchangeRatesMock.mock.calls) expect(call).toEqual([]);
    });

    it('anonymous refresh on /api/ppp is refused without hitting upstream', async () => {
      const res = await pppGET(new Request('http://localhost/api/ppp?refresh=true'));
      expect(res.status).toBe(403);
      expect(getPPPMultipliersMock).not.toHaveBeenCalled();
      expect(getImfPppMock).not.toHaveBeenCalled();
      expect(getExchangeRatesMock).not.toHaveBeenCalled();
    });

    it('a malformed or expired token does not unlock a PPP refresh', async () => {
      for (const headers of [{ 'x-pk-apple-token': 'nope' }, appleHeaders(null, testAppleToken({ iat: Math.floor(Date.now() / 1000) - 3600 })), { 'x-pk-google-token': 'short' }]) {
        const res = await pppGET(new Request('http://localhost/api/ppp?refresh=true', { headers }));
        expect(res.status).toBe(403);
      }
    });

    it('a store token header allows a PPP refresh (IMF and World Bank only; exchange rates are never refreshed on request)', async () => {
      for (const headers of [googleHeaders(null), appleHeaders(null)]) {
        const res = await pppGET(new Request('http://localhost/api/ppp?refresh=true', { headers: { ...headers, 'x-pk-oer-key': '0123456789abcdef0123456789abcdef' } }));
        expect(res.status).toBe(200);
      }
      expect(getPPPMultipliersMock).toHaveBeenCalledWith(true);
      expect(getImfPppMock).toHaveBeenCalledWith(true);
      for (const call of getExchangeRatesMock.mock.calls) expect(call).toEqual([]);
    });
  });

  describe('error responses do not leak upstream messages', () => {
    it('/api/exchange-rates 500', async () => {
      getExchangeRatesMock.mockRejectedValue(new Error('upstream said: app_id=secret'));
      const res = await exchangeRatesGET(new Request('http://localhost/api/exchange-rates'));
      const text = JSON.stringify(await res.json());
      expect(res.status).toBe(500);
      expect(text).not.toContain('secret');
    });

    it('/api/ppp fallback metadata', async () => {
      getExchangeRatesMock.mockRejectedValue(new Error('upstream said: app_id=secret'));
      const res = await pppGET(new Request('http://localhost/api/ppp'));
      const text = JSON.stringify(await res.json());
      expect(res.status).toBe(200);
      expect(text).not.toContain('internal detail');
      expect(text).not.toContain('secret');
    });
  });
});
