// How the UI names each region's PPP source and year, and the sources in use.
import { describe, it, expect } from 'vitest';
import { householdPppSummary, pppSourceLabel, pppSourceSummary } from '../ppp-source';

const entry = (pppYear?: number, pppStale?: boolean) => ({ pppMultiplier: 1, source: 'imf-weo' as const, pppYear, pppStale });

describe('pppSourceLabel', () => {
  it('names the live source and its year; nothing for other sources', () => {
    expect(pppSourceLabel('imf-weo', entry(2026))).toBe('IMF WEO PPP data (2026)');
    expect(pppSourceLabel('world-bank', entry(2020, true))).toBe('World Bank PPP data (2020, stale)');
    expect(pppSourceLabel('world-bank', undefined)).toBe('World Bank PPP data');
    expect(pppSourceLabel('static', entry(2026))).toBeNull();
  });
});

describe('pppSourceSummary', () => {
  it('lists the live sources that priced regions', () => {
    expect(
      pppSourceSummary([
        { source: 'imf-weo', edition: 'World Economic Outlook (October 2026)', regions: 180 },
        { source: 'world-bank', baseYear: 2024, regions: 5 },
      ])
    ).toBe('IMF World Economic Outlook (October 2026) • 180 regions; World Bank (2024) • 5 regions');
    expect(pppSourceSummary([{ source: 'world-bank', baseYear: 2024, regions: 0 }])).toBeNull();
    expect(pppSourceSummary(undefined)).toBeNull();
  });
});

describe('household PPP (ppp-household, PRI-260)', () => {
  const withHousehold = (pppYear?: number, pppStale?: boolean) => ({ ...entry(2026), household: { pppMultiplier: 0.5, source: 'world-bank' as const, pppYear, pppStale } });

  it("names the household figure's year, not the GDP one's", () => {
    expect(pppSourceLabel('world-bank', withHousehold(2025), 'ppp-household')).toBe('World Bank household PPP data (2025)');
    expect(pppSourceLabel('world-bank', withHousehold(2021, true), 'ppp-household')).toBe('World Bank household PPP data (2021, stale)');
    expect(pppSourceLabel('static', withHousehold(2021), 'ppp-household')).toBeNull();
    expect(pppSourceLabel('imf-weo', withHousehold(2025), 'ppp')).toBe('IMF WEO PPP data (2026)');
  });

  it('summarises live and static household regions', () => {
    expect(householdPppSummary({ baseYear: 2025, worldBankRegions: 150, staticRegions: 10 })).toBe('World Bank (2025) • 150 regions; built-in index • 10 regions');
    expect(householdPppSummary({ worldBankRegions: 0, staticRegions: 160, error: 'down' })).toBe('built-in index • 160 regions');
    expect(householdPppSummary(undefined)).toBeNull();
  });
});
