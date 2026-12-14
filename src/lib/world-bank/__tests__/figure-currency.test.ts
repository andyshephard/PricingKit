// Every World Bank PPP figure must be divided by the rate of the currency it
// is in (PRI-171, PRI-165): Liberia in US dollars, Sierra Leone in new leones,
// Zimbabwe in ZiG, Bulgaria in euros; Somalia and Venezuela have no rate to
// divide by. Figures: World Bank PA.NUS.PPP, most recent value, read 2026-12-12.
import { describe, it, expect } from 'vitest';
import { WORLD_BANK_FIGURE_CURRENCY, worldBankLiveFigures } from '../figure-currency';
import { PRICING_INDEX } from '@/lib/pricing/indexes/ppp';

const factors = { US: 1, GB: 0.7, LR: 0.462, SL: 5.159, ZW: 14.85, BG: 0.4057, SO: 12115.9, VE: 2.68e-11 };
const years = { US: 2025, GB: 2025, LR: 2025, SL: 2025, ZW: 2025, BG: 2025, SO: 2025, VE: 2011 };

describe('World Bank figure currencies', () => {
  const figures = worldBankLiveFigures(factors, years);

  it('names the currency of figures not in LOCAL_CURRENCIES', () => {
    expect(figures.LR).toEqual({ factor: 0.462, year: 2025, currency: 'USD' });
    expect(figures.SL).toEqual({ factor: 5.159, year: 2025, currency: 'SLE' });
    expect(figures.ZW).toEqual({ factor: 14.85, year: 2025, currency: 'ZWG' });
    expect(figures.BG).toEqual({ factor: 0.4057, year: 2025, currency: 'EUR' });
    expect(figures.GB).toEqual({ factor: 0.7, year: 2025 });
  });

  it('drops figures no exchange rate matches (Somalia: market rate; Venezuela: 2011 data)', () => {
    expect(figures.SO).toBeUndefined();
    expect(figures.VE).toBeUndefined();
    expect(WORLD_BANK_FIGURE_CURRENCY.SO).toBeNull();
    expect(WORLD_BANK_FIGURE_CURRENCY.VE).toBeNull();
  });

  it('skips a region without a year', () => {
    expect(worldBankLiveFigures({ US: 1, GB: 0.7 }, { US: 2025 })).toEqual({ US: { factor: 1, year: 2025 } });
  });
});

describe('static PRICING_INDEX entries for the same regions', () => {
  // PA.NUS.PPP over the official rate (PA.NUS.FCRF) or the Atlas rate (PA.NUS.ATLS), 2025
  it.each([
    ['LR', 0.462 / 1],
    ['SL', 5.159 / 22.657],
    ['ZW', 14.85 / 26.596],
    ['BG', 0.4057 / 0.887],
    ['SO', 12115.9 / 30103.46],
  ])('%s matches the World Bank derivation', (region, expected) => {
    expect(PRICING_INDEX[region].pppMultiplier).toBeCloseTo(expected, 1);
  });
});
