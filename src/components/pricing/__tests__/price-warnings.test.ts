import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it, expect } from 'vitest';
import { calculateBulkPrices } from '@/lib/pricing';
import { FALLBACK_EXCHANGE_RATES } from '@/lib/pricing/indexes/exchange-rates';
import { priceWarnings } from '../price-warnings';
import { RegionPriceWarnings } from '../region-price-warnings';

// Live rates for TRY (the built-in table's figure), so only the notes under test appear
const live = { base: 'USD', fetchedAt: '2026-12-14T00:00:00Z', rates: { ...FALLBACK_EXCHANGE_RATES } };

describe('priceWarnings', () => {
  it("passes on calculateRegionalPrice's notes for the preview row", () => {
    const stale = { TR: { pppMultiplier: 0.26, source: 'static' as const, pppYear: 2019, pppStale: true } };
    const [tr] = calculateBulkPrices(9.99, ['TR'], 'ppp', 'none', undefined, stale, { TR: 'TRY' }, live);
    expect(priceWarnings(tr)).toEqual(['TR: PPP data from 2019 is older than the staleness limit; the price may be off if prices or the currency moved since.']);
  });

  it("bulk modals price a stale live PPP figure from /api/ppp's cap policy with it, plus a note (no skips, PRI-211)", () => {
    // The entry /api/ppp returns under ?pppStale=cap for a 2019 figure: the figure itself, flagged
    const fresh = { TR: { pppMultiplier: 0.26, source: 'world-bank' as const, pppYear: 2029 } };
    const stale = { TR: { ...fresh.TR, pppYear: 2019, pppStale: true } };
    const [freshTr] = calculateBulkPrices(9.99, ['TR'], 'ppp', 'none', undefined, fresh, { TR: 'TRY' }, live);
    const [staleTr] = calculateBulkPrices(9.99, ['TR'], 'ppp', 'none', undefined, stale, { TR: 'TRY' }, live);
    expect(staleTr.error).toBeUndefined();
    expect(staleTr.rawPrice).toBe(freshTr.rawPrice);
    expect(staleTr.rawPrice).toBeGreaterThan(0);
    expect(priceWarnings(staleTr)).toEqual([expect.stringMatching(/^TR: PPP data from 2019 is older than the staleness limit/)]);
  });

  it('a price below the old index minimum is not raised, so there is no note (PRI-179)', () => {
    // direct: 0.10 USD -> 4.34 TRY (the old table's minimum was 19 TRY)
    const [tr] = calculateBulkPrices(0.1, ['TR'], 'direct', 'none', undefined, undefined, { TR: 'TRY' }, live);
    expect(tr.rawPrice).toBe(4.34);
    expect(priceWarnings(tr)).toEqual([]);
  });

  it('none when the price needed no adjustment', () => {
    const [tr] = calculateBulkPrices(9.99, ['TR'], 'direct', 'none', undefined, undefined, { TR: 'TRY' }, live);
    expect(priceWarnings(tr)).toEqual([]);
  });

  it("names the store's conversion or the fallback rate used for a currency without a live rate (PRI-197)", () => {
    const [xx, tr] = calculateBulkPrices(9.99, ['XX', 'TR'], 'direct', 'none', undefined, undefined, { XX: 'ZZZ', TR: 'TRY' }, { ...live, rates: {} }, 'USD', 'US', undefined, {
      store: { store: 'google-play', regions: { XX: { currency: 'ZZZ', unitsPerUsd: 2 } } },
    });
    expect(priceWarnings(xx)).toEqual(["XX: no exchange rate for ZZZ in the live exchange rates; used Google Play's own price conversion (1 USD = 2 ZZZ)"]);
    expect(priceWarnings(tr)).toEqual([expect.stringMatching(/^TR: no exchange rate for TRY in the live exchange rates; used PricingKit's built-in fallback rate \(2026-02-01\)/)]);
  });

  it('none for a region flagged with an error (the row says "Needs a manual price" instead)', () => {
    expect(priceWarnings({ error: 'MISSING_EXCHANGE_RATE', warnings: ['XX: no PPP figure in the built-in index'] })).toEqual([]);
  });
});

describe('RegionPriceWarnings', () => {
  it('shows each warning as visible text', () => {
    const html = renderToStaticMarkup(
      createElement(RegionPriceWarnings, {
        warnings: ['TR: PPP data from 2019 is older than the staleness limit', 'XX: no PPP figure in the built-in index'],
      })
    );
    expect(html).toContain('TR: PPP data from 2019 is older than the staleness limit');
    expect(html).toContain('XX: no PPP figure in the built-in index');
  });

  it('renders nothing without warnings', () => {
    expect(renderToStaticMarkup(createElement(RegionPriceWarnings, { warnings: [] }))).toBe('');
  });
});

describe('bulk pricing modals', () => {
  const modals = [
    'src/components/products/bulk-pricing-modal.tsx',
    'src/components/subscriptions/bulk-pricing-modal.tsx',
    'src/components/subscriptions/apple-subscription-bulk-pricing-modal.tsx',
  ];

  it.each(modals)('%s shows each preview row\'s price warnings', (file) => {
    const source = readFileSync(path.join(process.cwd(), file), 'utf8');
    // Google Play modals add the published price range notes (playPriceRangeWarnings)
    expect(source).toMatch(/<RegionPriceWarnings warnings=\{(?:\[\.\.\.)?priceWarnings\((calculated|preview)\)(?:, \.\.\.(?:\(platform === 'google' \? )?playPriceRangeWarnings\(calculated\)(?: : \[\]\))?\])?\} \/>/);
  });

  it('the App Store subscription modal carries the warnings into its preview rows', () => {
    const source = readFileSync(path.join(process.cwd(), modals[2]), 'utf8');
    expect(source).toContain('warnings: calculated.warnings,');
  });
});
