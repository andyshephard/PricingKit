// How the UI names each region's PPP source and year, and the sources in use.
import { describe, it, expect } from 'vitest';
import { pppSourceLabel, pppSourceSummary } from '../ppp-source';

const entry = (pppYear?: number, pppStale?: boolean) => ({ pppMultiplier: 1, minPrice: 0.99, suggestedRounding: 0.99, source: 'imf-weo' as const, pppYear, pppStale });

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
