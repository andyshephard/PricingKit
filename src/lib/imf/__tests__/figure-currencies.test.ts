// Every IMF figure must be divided by the rate of the currency it is in
// (PRI-172 review: Bulgaria in euros, Nauru without a local currency).
import { describe, it, expect } from 'vitest';
import { IMF_FIGURE_CURRENCY, IMF_TO_REGION, parseImfPppex } from '../pppex';
import { LOCAL_CURRENCIES } from '@/lib/pricing/indexes/ppp';

// IMF DataMapper /api/v2/PPPEX, WEO October 2026
const body = { values: { PPPEX: { USA: { 2026: 1 }, BGR: { 2025: 0.433, 2026: 0.444 }, NRU: { 2026: 1.914 }, SLE: { 2026: 5616 }, ZWE: { 2021: 0.019, 2024: 6.6, 2026: 11.5 } } } };

describe('IMF figure currencies', () => {
  const snap = parseImfPppex(body, new Date('2026-12-12T00:00:00Z'));

  it('Bulgaria is in EUR (euro since 2026-01-01; the IMF reports the whole series in euros)', () => {
    expect(snap.figures.BG.currency ?? LOCAL_CURRENCIES.BG).toBe('EUR');
  });

  it('Sierra Leone is in old leones: rescaled to new leones (SLE, 1000 old per new), never divided by the SLL rate', () => {
    expect(snap.figures.SL).toEqual({ factor: 5.616, year: 2026, currency: 'SLE' });
  });

  it('Zimbabwe is in ZiG (ZWG) from 2024, not the defunct ZWL', () => {
    expect(snap.figures.ZW).toEqual({ factor: 11.5, year: 2026, currency: 'ZWG' });
  });

  it('every region with an IMF figure has a currency to divide by', () => {
    const missing = Object.entries(snap.figures).filter(([r, f]) => !(f.currency ?? LOCAL_CURRENCIES[r])).map(([r]) => r);
    expect(missing).toEqual([]);
    expect(snap.figures.NR.currency ?? LOCAL_CURRENCIES.NR).toBe('AUD');
  });

  it('every mapped IMF code has a currency (IMF_FIGURE_CURRENCY or LOCAL_CURRENCIES)', () => {
    const missing = Object.entries(IMF_TO_REGION)
      .filter(([code, region]) => !(IMF_FIGURE_CURRENCY[code] ?? LOCAL_CURRENCIES[region]))
      .map(([code]) => code);
    expect(missing).toEqual([]);
  });
});
