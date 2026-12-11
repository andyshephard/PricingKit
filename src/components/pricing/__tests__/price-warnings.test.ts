import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it, expect } from 'vitest';
import { calculateBulkPrices } from '@/lib/pricing';
import { priceWarnings } from '../price-warnings';
import { RegionPriceWarnings } from '../region-price-warnings';

describe('priceWarnings', () => {
  it("passes on calculateRegionalPrice's minimum-price note for the preview row", () => {
    // direct: 0.10 USD -> 4.34 TRY, below the 19 TRY minimum
    const [tr] = calculateBulkPrices(0.1, ['TR'], 'direct', 'none', undefined, undefined, { TR: 'TRY' });
    expect(priceWarnings(tr)).toEqual(['Raised to the minimum price 19.00 TRY (was 4.34 TRY)']);
  });

  it('none when the price needed no adjustment', () => {
    const [tr] = calculateBulkPrices(9.99, ['TR'], 'direct', 'none', undefined, undefined, { TR: 'TRY' });
    expect(priceWarnings(tr)).toEqual([]);
  });

  it('none for a region flagged with an error (the row says "No exchange rate" instead)', () => {
    expect(priceWarnings({ error: 'MISSING_EXCHANGE_RATE', warnings: ['Minimum price not enforced: no exchange rate for XXX'] })).toEqual([]);
  });
});

describe('RegionPriceWarnings', () => {
  it('shows each warning as visible text', () => {
    const html = renderToStaticMarkup(
      createElement(RegionPriceWarnings, {
        warnings: ['Raised to the minimum price 19.00 TRY (was 4.34 TRY)', 'Minimum price not enforced: no exchange rate for TRY'],
      })
    );
    expect(html).toContain('Raised to the minimum price 19.00 TRY (was 4.34 TRY)');
    expect(html).toContain('Minimum price not enforced: no exchange rate for TRY');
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
    expect(source).toMatch(/<RegionPriceWarnings warnings=\{priceWarnings\((calculated|preview)\)\} \/>/);
  });

  it('the App Store subscription modal carries the warnings into its preview rows', () => {
    const source = readFileSync(path.join(process.cwd(), modals[2]), 'utf8');
    expect(source).toContain('warnings: calculated.warnings,');
  });
});
