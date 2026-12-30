// The static household consumption PPP index (ppp-household strategy, PRI-260):
// World Bank PA.NUS.PRVT.PP over PA.NUS.ATLS, same country and year. Raw
// figures, never clamped (PRI-26), each with its data year.
import { describe, it, expect } from 'vitest';
import {
  DEFAULT_HOUSEHOLD_PPP_MULTIPLIER,
  getHouseholdPppMultiplier,
  hasHouseholdPppEntry,
  HOUSEHOLD_PPP_DATA_YEAR,
  HOUSEHOLD_PPP_INDEX,
} from '../ppp-household';
import { REFERENCE_DATA } from '../../freshness';

describe('HOUSEHOLD_PPP_INDEX', () => {
  it('every entry is { regionCode, pppMultiplier, year } keyed by its own region code', () => {
    for (const [code, entry] of Object.entries(HOUSEHOLD_PPP_INDEX)) {
      expect(Object.keys(entry).sort(), code).toEqual(['pppMultiplier', 'regionCode', 'year']);
      expect(entry.regionCode).toBe(code);
      expect(code).toMatch(/^[A-Z]{2}$/);
    }
  });

  it('every figure is positive and none sits at the old clamp limits (no clamped values)', () => {
    for (const [code, entry] of Object.entries(HOUSEHOLD_PPP_INDEX)) {
      expect(Number.isFinite(entry.pppMultiplier) && entry.pppMultiplier > 0, code).toBe(true);
      expect([0.1, 2.0], code).not.toContain(entry.pppMultiplier);
    }
  });

  it('every data year is a whole year no later than the snapshot year; the US is exactly 1', () => {
    for (const [code, entry] of Object.entries(HOUSEHOLD_PPP_INDEX)) {
      expect(Number.isInteger(entry.year) && entry.year >= 2015 && entry.year <= HOUSEHOLD_PPP_DATA_YEAR, code).toBe(true);
    }
    expect(HOUSEHOLD_PPP_INDEX.US).toEqual({ regionCode: 'US', pppMultiplier: 1.0, year: HOUSEHOLD_PPP_DATA_YEAR });
  });

  it.each([
    // PA.NUS.PRVT.PP / PA.NUS.ATLS as read on 2026-12-30: converted from the figure's own currency, never excluded
    ['LR', 0.5335 / 1, 2025],
    ['SO', 0.3991 / 1, 2021],
    ['SL', 6.9256 / 22.6574, 2025],
    ['BG', 0.4146 / 0.8871, 2025],
    ['GB', 0.7015 / 0.7595, 2025],
  ])('%s matches the World Bank derivation', (region, expected, year) => {
    expect(HOUSEHOLD_PPP_INDEX[region].pppMultiplier).toBeCloseTo(expected, 1);
    expect(HOUSEHOLD_PPP_INDEX[region].year).toBe(year);
  });

  it('a region without a figure gets the default, and hasHouseholdPppEntry says so', () => {
    expect(hasHouseholdPppEntry('TW')).toBe(false);
    expect(getHouseholdPppMultiplier('TW')).toBe(DEFAULT_HOUSEHOLD_PPP_MULTIPLIER);
    expect(hasHouseholdPppEntry('IN')).toBe(true);
    expect(getHouseholdPppMultiplier('IN')).toBe(HOUSEHOLD_PPP_INDEX.IN.pppMultiplier);
  });

  it('has a REFERENCE_DATA entry with the snapshot data year', () => {
    expect(REFERENCE_DATA.pppHousehold).toMatchObject({ id: 'pppHousehold', dataYear: HOUSEHOLD_PPP_DATA_YEAR, asOf: `${HOUSEHOLD_PPP_DATA_YEAR}-12-31` });
  });
});
