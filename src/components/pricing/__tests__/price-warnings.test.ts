import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it, expect } from 'vitest';
import { calculateBulkPrices } from '@/lib/pricing';
import { priceWarnings } from '../price-warnings';
import { RegionPriceWarnings } from '../region-price-warnings';

describe('priceWarnings', () => {
  it("passes on calculateRegionalPrice's notes for the preview row", () => {
    const stale = { TR: { pppMultiplier: 0.26, source: 'static' as const, pppYear: 2019, pppStale: true } };
    const [tr] = calculateBulkPrices(9.99, ['TR'], 'ppp', 'none', undefined, stale, { TR: 'TRY' });
    expect(priceWarnings(tr)).toEqual(['TR: PPP data from 2019 is older than the staleness limit; the price may be off if prices or the currency moved since.']);
  });

  it('a price below the old index minimum is not raised, so there is no note (PRI-179)', () => {
    // direct: 0.10 USD -> 4.34 TRY (the old table's minimum was 19 TRY)
    const [tr] = calculateBulkPrices(0.1, ['TR'], 'direct', 'none', undefined, undefined, { TR: 'TRY' });
    expect(tr.rawPrice).toBe(4.34);
    expect(priceWarnings(tr)).toEqual([]);
  });

  it('none when the price needed no adjustment', () => {
    const [tr] = calculateBulkPrices(9.99, ['TR'], 'direct', 'none', undefined, undefined, { TR: 'TRY' });
    expect(priceWarnings(tr)).toEqual([]);
  });

  it('none for a region flagged with an error (the row says "No exchange rate" instead)', () => {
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
