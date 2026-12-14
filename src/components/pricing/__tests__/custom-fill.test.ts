import { describe, it, expect } from 'vitest';
import { appendFilledToTable, customPricing } from '../custom-fill';
import { referenceDataFor } from '../reference-data-badges';
import { calculateBulkPrices, parseMultiplierText, pppFillMultiplier } from '@/lib/pricing';

describe('custom strategy in the bulk modals: territories the table leaves out', () => {
  it('prices every previewed region; the missing ones get their PPP multiplier, marked as filled (never 1.0)', () => {
    const regions = ['US', 'GB', 'IN', 'BR'];
    const pricing = customPricing({ GB: '0.9' }, 'US', regions, (code) => pppFillMultiplier(code, 'US'));
    expect(pricing.regions).toEqual(regions);
    expect(Object.keys(pricing.filled)).toEqual(['BR', 'IN']);
    expect(pricing.relative.IN).toBeCloseTo(pppFillMultiplier('IN', 'US'), 4);
    expect(pricing.relative.IN).not.toBe(1);
    expect(pricing.relative.GB).toBe(0.9);
    expect(pricing.relative.US).toBe(1);
    expect(pricing.fillNote('IN')).toMatch(/^Not in your table: priced with its PPP multiplier \(0\.\d+\)$/);
    expect(pricing.fillNote('GB')).toBeUndefined();
    expect(pricing.fillNote('US')).toBeUndefined();
    // The filled price is the PPP strategy's price (same multiplier source)
    const [custom] = calculateBulkPrices(10, ['IN'], 'custom', 'none', pricing.relative, undefined, { IN: 'INR' });
    const [ppp] = calculateBulkPrices(10, ['IN'], 'ppp', 'none', undefined, undefined, { IN: 'INR' });
    expect(custom.rawPrice).toBeCloseTo(ppp.rawPrice, 0);
  });

  it('works with alpha-3 regions (App Store) and passes the modal its own code', () => {
    const seen: string[] = [];
    const pricing = customPricing({ GB: '0.9' }, 'USA', ['USA', 'GBR', 'IND'], (code) => {
      seen.push(code);
      return 0.25;
    });
    expect(seen).toEqual(['IND']);
    expect(pricing.filled).toEqual({ IN: '0.25' });
    expect(pricing.relative.IND).toBe(0.25);
    expect(pricing.fillNote('IND')).toMatch(/0\.25/);
  });

  it('keeps the price when the table has a base multiplier (fill in table units)', () => {
    const pricing = customPricing({ US: '2', GB: '1.8' }, 'US', ['US', 'GB', 'IN'], () => 0.25);
    expect(pricing.filled).toEqual({ IN: '0.5' });
    expect(pricing.relative.IN).toBe(0.25);
    expect(pricing.relative.GB).toBe(0.9);
  });

  it('prices with the PPP ratio whatever the base multiplier; out-of-range table values are not copyable (review PRI-202)', () => {
    const pricing = customPricing({ US: '0.05' }, 'US', ['US', 'IN', 'BR'], (code) => ({ IN: 0.15, BR: 0.5 })[code]!);
    expect(pricing.relative.IN).toBe(0.15);
    expect(pricing.relative.IND).toBe(0.15);
    expect(pricing.filled).toEqual({ BR: '0.025', IN: '0.0075' });
    expect(pricing.copyable).toEqual({ BR: '0.025' });
    expect(pricing.fillNote('IN')).toMatch(/\(0\.0075\); outside the table range 0\.01 to 10, so it can't be copied/);
    expect(pricing.fillNote('BR')).not.toMatch(/outside/);
    expect(referenceDataFor('custom')).not.toContain('ppp');
    expect(referenceDataFor('custom', { pppFills: true })).toEqual(expect.arrayContaining(['pppImf', 'ppp']));
  });

  it('prices nothing until a table has been read', () => {
    expect(customPricing(undefined, 'US', ['US', 'IN'], () => 0.5)).toMatchObject({ regions: [], relative: {}, filled: {} });
  });

  it('copies the fills into the table so they can be edited; they then count as typed', () => {
    const text = appendFilledToTable('GB=0.9\n', { IN: '0.3', BR: '0.45' });
    expect(text).toBe('GB=0.9\nIN=0.3\nBR=0.45\n');
    const table = parseMultiplierText(text);
    expect(customPricing(table, 'US', ['US', 'GB', 'IN', 'BR'], () => 0.5).filled).toEqual({});
    const csv = appendFilledToTable('territory,currency,multiplier\nGB,GBP,0.9', { IN: '0.3' });
    expect(csv).toBe('territory,currency,multiplier\nGB,GBP,0.9\nIN,,0.3\n');
    expect(parseMultiplierText(csv)).toEqual({ GB: '0.9', IN: '0.3' });
    expect(appendFilledToTable('GB=0.9', {})).toBe('GB=0.9');
  });
});
