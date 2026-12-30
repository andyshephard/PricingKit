// Phase 8 core: reference data freshness, stale PPP policies, the custom
// multiplier strategy (inline and CSV), proceeds and consent spec options.
import { describe, it, expect } from 'vitest';
import {
  ageInDays,
  calculateRegionalPrice,
  checkFreshness,
  DEFAULT_MAX_AGE_DAYS,
  MultiplierCsvError,
  parseMultiplierCsv,
  parseMultiplierText,
  relativeMultipliers,
  decimalFromNumber,
  normalizeDecimal,
  pppFillMultiplier,
  fillMissingMultipliers,
  cpiRatioSince,
  latestCpiYear,
  parsePricingSpec,
  PricingSpecError,
  pppStalenessAdjustment,
  REFERENCE_DATA,
  specTargets,
  type PricingSpecProduct,
  type ProductPriceState,
} from '@/lib/pricing';
import { PRICE_TIER_DATA_GENERATED_AT } from '@/lib/apple-connect/price-tier-data';
import { serializePricesCsv, type PricesCsvEntry } from '@/lib/pricing/prices-csv';

const appleSub = { platform: 'apple', type: 'subscription', id: '1234567890' } as const;
const playPlan = { platform: 'google', type: 'subscription', productId: 'pro', basePlanId: 'annual' } as const;
const spec = (products: unknown[], extra: object = {}, app: unknown = { bundleId: 'com.example.app' }) => ({ kind: 'pricingkit.spec', schemaVersion: 1, app, products, ...extra });
function problems(input: unknown): string[] {
  try {
    parsePricingSpec(input);
  } catch (error) {
    if (error instanceof PricingSpecError) return error.issues;
    throw error;
  }
  return [];
}
const state = (product: ProductPriceState['product']): ProductPriceState => ({
  product,
  capturedAt: '2030-01-01T00:00:00Z',
  territories: {
    US: { territory: 'US', currency: 'USD', current: { currency: 'USD', amount: '9.99' } },
    GB: { territory: 'GB', currency: 'GBP', current: { currency: 'GBP', amount: '8.99' } },
    IN: { territory: 'IN', currency: 'INR', current: { currency: 'INR', amount: '799' } },
    TR: { territory: 'TR', currency: 'TRY', current: { currency: 'TRY', amount: '199.99' } },
  },
});

describe('reference data freshness', () => {
  it('records the date of each built-in data set', () => {
    expect(REFERENCE_DATA.ppp).toMatchObject({ dataYear: 2024, caveat: expect.stringMatching(/assumed/) });
    expect(REFERENCE_DATA.fallbackExchangeRates.asOf).toBe('2026-02-01');
    expect(REFERENCE_DATA.netflix.asOf).toBe('2026-04-09');
    expect(REFERENCE_DATA.bigmac.asOf).toBe('2025-01-01');
    expect(REFERENCE_DATA.appleTiers.asOf).toBe(PRICE_TIER_DATA_GENERATED_AT);
  });

  it('judges age against a maximum, and an unknown date as stale', () => {
    const now = new Date('2026-03-18T12:00:00Z');
    expect(ageInDays('2026-02-01', now)).toBe(45);
    expect(ageInDays('2026-02-01T00:00:00Z', now)).toBe(45);
    expect(ageInDays('soon', now)).toBeUndefined();
    expect(checkFreshness(REFERENCE_DATA.fallbackExchangeRates, now)).toMatchObject({ ageDays: 45, maxAgeDays: DEFAULT_MAX_AGE_DAYS.fallbackExchangeRates, stale: false });
    const later = checkFreshness(REFERENCE_DATA.fallbackExchangeRates, new Date('2026-03-19T00:00:00Z'));
    expect(later).toMatchObject({ stale: true, message: expect.stringMatching(/as of 2026-02-01, 46 days old \(older than 45 days; refresh it\)/) });
    expect(checkFreshness({ id: 'exchangeRates', label: 'Spec rates' }, now)).toMatchObject({ stale: true, message: 'Spec rates: date unknown, so its age can\'t be checked' });
    expect(checkFreshness(REFERENCE_DATA.bigmac, now, 10_000).stale).toBe(false);
  });
});

describe('stale PPP factors', () => {
  it('cap (default): data older than maxAgeYears is not used', () => {
    expect(pppStalenessAdjustment(2024, 2027)).toEqual({ ok: true, factorRatio: 1, stale: false, ageYears: 3 });
    expect(pppStalenessAdjustment(2024, 2028)).toMatchObject({ ok: false, stale: true, ageYears: 4, reason: expect.stringMatching(/more than 3/) });
    expect(pppStalenessAdjustment(2024, 2028, { maxAgeYears: 5 }).ok).toBe(true);
  });

  it('inflate: multiplies by the territory CPI ratio over the base territory one', () => {
    const r = pppStalenessAdjustment(2024, 2030, { mode: 'inflate' }, { cpiRatio: 2.4, baseCpiRatio: 1.2 });
    expect(r).toMatchObject({ ok: true, stale: true, factorRatio: 2 });
    expect(pppStalenessAdjustment(2024, 2030, { mode: 'inflate' }, { baseCpiRatio: 1.2 })).toMatchObject({ ok: false, reason: expect.stringMatching(/no CPI ratio/) });
  });

  it("custom's PPP fills follow the staleness policy: stale data is used with a warning under cap, inflated under inflate (no skips)", () => {
    const now = new Date('2030-01-01T00:00:00Z');
    const custom = (extra: object = {}): PricingSpecProduct => ({ product: appleSub, targets: { type: 'strategy', strategy: 'custom', base: { territory: 'US', amount: '10' }, territories: ['US', 'IN'], multipliers: { US: '1' }, ...extra } as PricingSpecProduct['targets'] });
    const capped = specTargets(custom(), state(appleSub), { now });
    expect(capped.skipped).toEqual([]);
    expect(capped.targets.IN).toBeDefined();
    expect(capped.warnings).toEqual([{ territory: 'IN', message: expect.stringMatching(/PPP data from \d{4} is \d+ years old .*; the PPP fill uses it anyway \(no skips\)/) }]);
    const today = specTargets(custom(), state(appleSub), { now: new Date('2026-10-27T00:00:00Z') });
    expect(today.warnings).toBeUndefined();
    expect(capped.targets.IN).toEqual(today.targets.IN);
    expect(capped.pppPastLimit).toEqual(['IN']);
    expect(today.pppPastLimit).toBeUndefined();
    const inflated = specTargets(custom({ pppStaleness: { mode: 'inflate', cpi: { US: '1.1', IN: '1.32' } } }), state(appleSub), { now });
    expect(Number(inflated.targets.IN.amount) / Number(today.targets.IN.amount)).toBeCloseTo(1.2, 2);
    expect(Number(inflated.filled!.IN) / Number(today.filled!.IN)).toBeCloseTo(1.2, 3);
    expect(inflated.warnings).toEqual([{ territory: 'IN', message: expect.stringMatching(/^PPP fill: PPP data from \d{4} inflated by relative CPI x1\.2000/) }]);
    expect(inflated.pppPastLimit).toBeUndefined();
    // A full table reads no PPP data, so no staleness warning
    expect(specTargets(custom({ multipliers: { US: '1', IN: '0.4' } }), state(appleSub), { now }).warnings).toBeUndefined();
    expect(problems(spec([custom({ pppStaleness: { maxAgeYears: 10 } })]))).toEqual([]);
  });

  it('a spec plan in 2030 prices stale PPP territories with a warning (cap, no skips: PRI-211), or inflates them with the spec CPI table', () => {
    const now = new Date('2030-01-01T00:00:00Z');
    const ppp = (extra: object = {}): PricingSpecProduct => ({ product: appleSub, targets: { type: 'strategy', strategy: 'ppp', base: { territory: 'US', amount: '9.99' }, ...extra } as PricingSpecProduct['targets'] });
    const today = specTargets(ppp(), state(appleSub), { now: new Date('2026-10-27T00:00:00Z') });
    expect(Object.keys(today.targets).sort()).toEqual(['GB', 'IN', 'TR', 'US']);
    expect(today.pppPastLimit).toBeUndefined();

    // cap: every territory priced with the stale figure as it is (same targets as today), each with a warning
    const capped = specTargets(ppp(), state(appleSub), { now });
    expect(capped.skipped).toEqual([]);
    expect(capped.targets).toEqual(today.targets);
    expect(capped.pppPastLimit).toEqual(['GB', 'IN', 'TR', 'US']);
    expect(capped.warnings).toEqual(
      ['GB', 'IN', 'TR', 'US'].map((territory) => ({ territory, message: expect.stringMatching(/^PPP data from 2024 is 6 years old \(more than 3\); .*; priced with it anyway \(no skips\)$/) }))
    );

    const fresh = specTargets(ppp({ pppStaleness: { maxAgeYears: 10 } }), state(appleSub), { now });
    expect(fresh.warnings).toBeUndefined();
    expect(fresh.pppPastLimit).toBeUndefined();
    const inflated = specTargets(ppp({ pppStaleness: { mode: 'inflate', cpi: { US: '1.1', IN: '1.32' } } }), state(appleSub), { now });
    // IN: multiplier x 1.32 / 1.1 = x1.2; US unchanged; GB and TR have no CPI ratio, so they're priced as under cap
    expect(Number(inflated.targets.IN.amount) / Number(fresh.targets.IN.amount)).toBeCloseTo(1.2, 2);
    expect(inflated.targets.US).toEqual(fresh.targets.US);
    expect(inflated.skipped).toEqual([]);
    expect(inflated.targets.GB).toEqual(fresh.targets.GB);
    expect(inflated.targets.TR).toEqual(fresh.targets.TR);
    expect(inflated.pppPastLimit).toEqual(['GB', 'TR']);
    expect(inflated.warnings).toEqual(expect.arrayContaining([
      { territory: 'IN', message: expect.stringMatching(/inflated by relative CPI x1\.2000/) },
      { territory: 'GB', message: expect.stringMatching(/no CPI ratio was given to inflate it; priced with it anyway \(no skips\)$/) },
    ]));
  });

  it('strategy specs use index figures as they are: IN base -> CH about 5.6x, no clamp (PRI-26)', () => {
    const now = new Date('2026-10-27T00:00:00Z');
    const withCh: ProductPriceState = { ...state(appleSub), territories: { ...state(appleSub).territories, CH: { territory: 'CH', currency: 'CHF', current: { currency: 'CHF', amount: '9.00' } } } };
    const targets = { type: 'strategy', strategy: 'ppp', base: { territory: 'IN', amount: '1000' }, territories: ['IN', 'CH'], exchangeRates: { USD: '1', INR: '100', CHF: '0.8' } };
    const result = specTargets({ product: appleSub, targets } as PricingSpecProduct, withCh, { now });
    // 1000 INR = 10 USD, x 1.23 / 0.22, x 0.8 CHF/USD
    expect(Number(result.targets.CH.amount)).toBeCloseTo(10 * (1.23 / 0.22) * 0.8, 1);
    expect(result.warnings).toBeUndefined();
  });

  it('a CPI-inflated PPP figure is not clamped either: it is used as it is and the plan warns (PRI-26)', () => {
    const now = new Date('2030-01-01T00:00:00Z');
    const ppp = (extra: object): PricingSpecProduct => ({ product: appleSub, targets: { type: 'strategy', strategy: 'ppp', base: { territory: 'US', amount: '9.99' }, territories: ['US', 'TR'], ...extra } as PricingSpecProduct['targets'] });
    const fresh = specTargets(ppp({ pppStaleness: { maxAgeYears: 10 } }), state(appleSub), { now });
    const inflated = specTargets(ppp({ pppStaleness: { mode: 'inflate', cpi: { US: '1', TR: '30' } } }), state(appleSub), { now });
    expect(Number(inflated.targets.TR.amount) / Number(fresh.targets.TR.amount)).toBeCloseTo(30, 1);
    expect(inflated.warnings).toEqual(expect.arrayContaining([
      { territory: 'TR', message: expect.stringMatching(/^PPP figure \d+\.\d\dx the US level is outside 0\.1 to 2\.0; .*The price was not adjusted\.$/) },
    ]));
  });
});

describe('custom strategy', () => {
  const custom = (extra: object): PricingSpecProduct => ({ product: appleSub, targets: { type: 'strategy', strategy: 'custom', base: { territory: 'US', amount: '10' }, ...extra } as PricingSpecProduct['targets'] });

  it('prices the territories in its table, relative to the base territory multiplier', () => {
    const result = specTargets(custom({ multipliers: { GB: '0.9', IN: '0.4' } }), state(appleSub));
    expect(Object.keys(result.targets).sort()).toEqual(['GB', 'IN']);
    const expected = (territory: string, currency: string, m: number) => calculateRegionalPrice(10, territory, 'custom', 'none', m, undefined, { [territory]: currency }, undefined, 'USD', 'US').rawPrice;
    expect(Number(result.targets.IN.amount)).toBeCloseTo(expected('IN', 'INR', 0.4), 1);
    // A base multiplier of 2 halves every ratio
    const halved = specTargets(custom({ multipliers: { US: '2', GB: '0.9', IN: '0.4' } }), state(appleSub));
    expect(Number(halved.targets.IN.amount)).toBeCloseTo(expected('IN', 'INR', 0.2), 1);
    expect(halved.targets.US).toEqual({ currency: 'USD', amount: '10' });
  });

  it('the table is not raised to a minimum price (PRI-43, PRI-179)', () => {
    // 0.99 x 0.3 x 43.41 = 12.89 TRY (the old index minimum was 19); 1.99 x 0.3 x 0.73 = 0.44 GBP (was 0.79)
    const tr = specTargets({ product: appleSub, targets: { type: 'strategy', strategy: 'custom', base: { territory: 'US', amount: '0.99' }, multipliers: { TR: '0.3' } } as PricingSpecProduct['targets'] }, state(appleSub));
    expect(tr.targets.TR).toEqual({ currency: 'TRY', amount: '12.89' });
    expect(tr.warnings).toBeUndefined();
    const gb = specTargets({ product: appleSub, targets: { type: 'strategy', strategy: 'custom', base: { territory: 'US', amount: '1.99' }, multipliers: { GB: '0.3' } } as PricingSpecProduct['targets'] }, state(appleSub));
    expect(Number(gb.targets.GB.amount)).toBeLessThan(0.79);
  });

  it('an index strategy is not raised to a minimum either, and adds no plan warning (PRI-179)', () => {
    const result = specTargets({ product: appleSub, targets: { type: 'strategy', strategy: 'direct', base: { territory: 'US', amount: '0.1' }, territories: ['TR'] } as PricingSpecProduct['targets'] }, state(appleSub));
    expect(result.targets.TR).toEqual({ currency: 'TRY', amount: '4.34' });
    expect(result.warnings).toBeUndefined();
  });

  it('"all" or a list fills territories without a multiplier from PPP (static index), never skipped, never 1.0', () => {
    const result = specTargets(custom({ multipliers: { GB: '0.9' }, territories: 'all' }), state(appleSub));
    expect(Object.keys(result.targets).sort()).toEqual(['GB', 'IN', 'TR', 'US']);
    expect(result.skipped).toEqual([]);
    expect(Object.keys(result.filled ?? {})).toEqual(['IN', 'TR']);
    // The fill is the PPP strategy's own multiplier relative to the base, so the price matches the ppp strategy's
    const ppp = specTargets({ ...custom({}), targets: { type: 'strategy', strategy: 'ppp', base: { territory: 'US', amount: '10' }, territories: ['IN'] } } as PricingSpecProduct, state(appleSub));
    expect(Number(result.targets.IN.amount)).toBeCloseTo(Number(ppp.targets.IN.amount), 0);
    expect(result.filled!.IN).toBe(normalizeDecimal(decimalFromNumber(pppFillMultiplier('IN', 'US'), 4)));
    expect(result.filled!.IN).not.toBe('1');
    // In table units: with a base multiplier of 2, the fill doubles (so the ratio, and the price, stay the same)
    const doubled = specTargets(custom({ multipliers: { US: '2', GB: '0.9' }, territories: ['IN'] }), state(appleSub));
    expect(Number(doubled.filled!.IN)).toBeCloseTo(Number(result.filled!.IN) * 2, 3);
    expect(doubled.targets.IN).toEqual(result.targets.IN);
  });

  it('is validated: a table, in range, covering the listed territories, custom only', () => {
    const p = (targets: object) => problems(spec([{ product: appleSub, targets: { type: 'strategy', base: { territory: 'US', amount: '10' }, ...targets } }]));
    expect(p({ strategy: 'custom', multipliers: { GB: '0.9' } })).toEqual([]);
    expect(p({ strategy: 'custom', multipliers: {} })).toEqual([expect.stringMatching(/needs "multipliers"/)]);
    expect(p({ strategy: 'custom', multipliers: { GB: '0' } })).toEqual([expect.stringMatching(/multipliers\.GB: must be from 0\.01 to 10/)]);
    expect(p({ strategy: 'custom', multipliers: { GB: '11' } })).toHaveLength(1);
    expect(p({ strategy: 'custom', multipliers: { GB: 'x' } })).toHaveLength(1);
    expect(p({ strategy: 'custom', multipliers: { GBR: '1' } })).toEqual([expect.stringMatching(/multipliers\.GBR/)]);
    // Listed territories missing from the table are filled from PPP, not refused
    expect(p({ strategy: 'custom', multipliers: { GB: '0.9' }, territories: ['GB', 'IN', 'US'] })).toEqual([]);
    expect(p({ strategy: 'ppp', multipliers: { GB: '0.9' } })).toEqual([expect.stringMatching(/custom strategy only/)]);
  });
});

describe('fillMissingMultipliers', () => {
  it('fills only the territories the table leaves out: priced with the unclamped ratio, table units for display', () => {
    const ppp = (t: string) => ({ IN: 0.333333, TR: 50, BR: 0.0001 })[t] ?? NaN;
    expect(fillMissingMultipliers({ GB: '0.9' }, 'US', ['US', 'GB', 'IN', 'TR', 'BR', 'IN'], ppp)).toEqual({
      BR: { relative: 0.0001, table: '0.0001', copyable: false },
      IN: { relative: 0.333333, table: '0.3333', copyable: true },
      TR: { relative: 50, table: '50', copyable: false },
    });
    expect(fillMissingMultipliers({ US: '2' }, 'US', ['IN'], ppp)).toEqual({ IN: { relative: 0.333333, table: '0.6667', copyable: true } });
  });

  it('a table base multiplier never changes the ratio, even where the table-unit value is out of range (review PRI-202)', () => {
    const small = fillMissingMultipliers({ US: '0.05' }, 'US', ['IN'], () => 0.15);
    expect(small.IN.relative).toBe(0.15);
    expect(small.IN).toMatchObject({ table: '0.0075', copyable: false });
    const large = fillMissingMultipliers({ US: '8' }, 'US', ['IN'], () => 1.5);
    expect(large.IN).toEqual({ relative: 1.5, table: '12', copyable: false });
    // ...and the spec prices IN with PPP's ratio, as the ppp strategy does
    const base = (multipliers: Record<string, string>) =>
      specTargets({ product: appleSub, targets: { type: 'strategy', strategy: 'custom', base: { territory: 'US', amount: '10' }, territories: ['US', 'IN'], multipliers } as PricingSpecProduct['targets'] }, state(appleSub));
    expect(base({ US: '0.05' }).targets.IN).toEqual(base({ US: '1' }).targets.IN);
    expect(base({ US: '8' }).targets.IN).toEqual(base({ US: '1' }).targets.IN);
  });

  it('pppFillMultiplier is the ppp strategy multiplier relative to the base (dynamic data when given)', () => {
    expect(pppFillMultiplier('US', 'US')).toBe(1);
    expect(pppFillMultiplier('IN', 'US')).toBe(calculateRegionalPrice(1, 'IN', 'ppp', 'none', undefined, undefined, { IN: 'INR' }, undefined, 'USD', 'US').multiplier);
    const dynamic = { IN: { pppMultiplier: 0.5, minPrice: 0, suggestedRounding: 1 }, US: { pppMultiplier: 1, minPrice: 0, suggestedRounding: 1 } } as never;
    expect(pppFillMultiplier('IN', 'US', dynamic)).toBeCloseTo(0.5, 6);
    expect(pppFillMultiplier('IND', 'USA', dynamic)).toBeCloseTo(0.5, 6);
  });
});

describe('multiplier CSV', () => {
  it('reads territory and multiplier columns, e.g. a price export with a multiplier column added', () => {
    const csv = [
      'schema_version,exported_at,platform,app_id,product_type,product_id,base_plan_id,territory,currency,amount,proceeds,availability,multiplier',
      '1,2030-01-01T00:00:00Z,apple,com.example.app,subscription,1,,GB,GBP,8.99,6.29,,0.9',
      '1,2030-01-01T00:00:00Z,apple,com.example.app,subscription,1,,IN,INR,799,559,,"0.40"',
      '1,2030-01-01T00:00:00Z,apple,com.example.app,subscription,1,,US,USD,9.99,6.99,,',
    ].join('\r\n');
    expect(parseMultiplierCsv(csv)).toEqual({ GB: '0.9', IN: '0.4' });
    expect(parseMultiplierCsv('﻿Territory,Multiplier\nGB,1.1\n')).toEqual({ GB: '1.1' });
  });

  it('reports problems by line and column name, never by cell contents', () => {
    const fail = (text: string) => {
      try {
        parseMultiplierCsv(text);
      } catch (error) {
        expect(error).toBeInstanceOf(MultiplierCsvError);
        return (error as MultiplierCsvError).issues;
      }
      throw new Error('expected an error');
    };
    expect(fail('country,multiplier\nGB,1')).toEqual(['the header has no "territory" column']);
    expect(fail('territory,multiplier\nsecret-value,1\nGB,=cmd()\nGB,1\nGB,2')).toEqual([
      'line 2: territory must be ISO 3166-1 alpha-2, e.g. "GB"',
      'line 3: the multiplier must be a plain decimal such as 0.8',
      'line 5: the territory is listed twice',
    ]);
    expect(fail('territory,multiplier\nGB,')).toEqual(['no row has a multiplier']);
    expect(fail('territory,multiplier\n"GB,1')).toEqual(['line 2: a quoted field is not closed']);
    expect(fail('')).toEqual(['the file is empty']);
  });
});

describe('multiplier CSV from a prices CSV export', () => {
  const entry = (territory: string, currency: string, price: string, offer?: { offerKind: 'apple.promo'; offerKey: string }) =>
    ({ app: 'com.example.app', platform: 'apple', productType: 'subscription', product: '123', territory, currency, price, ...offer }) as PricesCsvEntry;
  const withMultipliers = (csv: string, multipliers: Record<number, string>) =>
    csv
      .trimEnd()
      .split('\r\n')
      .map((line, i) => (i === 0 ? line : i === 1 ? `${line},multiplier` : `${line},${multipliers[i] ?? ''}`))
      .join('\r\n');

  it('skips the format line and reads the export with a multiplier column added', () => {
    const csv = serializePricesCsv([entry('GB', 'GBP', '4.99'), entry('IN', 'INR', '399'), entry('US', 'USD', '5.99')]);
    expect(csv.startsWith('# pricingkit.prices v1')).toBe(true);
    expect(parseMultiplierCsv(withMultipliers(csv, { 2: '0.9', 3: '0.4' }))).toEqual({ GB: '0.9', IN: '0.4' });
    expect(parseMultiplierText(withMultipliers(csv, { 2: '0.9' }))).toEqual({ GB: '0.9' });
  });

  it('ignores offer rows, so filling the multiplier on every row of a territory is fine', () => {
    const csv = serializePricesCsv([entry('GB', 'GBP', '4.99'), entry('GB', 'GBP', '2.99', { offerKind: 'apple.promo', offerKey: 'HALF' })]);
    const lines = csv.trimEnd().split('\r\n');
    expect(lines).toHaveLength(4);
    expect(parseMultiplierCsv(withMultipliers(csv, { 2: '0.9', 3: '0.9' }))).toEqual({ GB: '0.9' });
  });

  it('names source lines, counting blank lines and quoted newlines', () => {
    expect(() => parseMultiplierCsv('territory,multiplier\n\nGB,abc\n')).toThrow(/line 3: the multiplier/);
    expect(() => parseMultiplierCsv('note,territory,multiplier\n"a\nb",GB,1\n"c",GB,2\n')).toThrow(/line 4: the territory is listed twice/);
    expect(() => parseMultiplierCsv('# pricingkit.prices v1\nterritory,multiplier\nGB,x\n')).toThrow(/line 3: the multiplier/);
  });
});

describe('multiplier tables typed in the web app', () => {
  it('reads GB=0.9 lines or CSV, checks the range, and makes them relative to the base', () => {
    expect(parseMultiplierText('gb=0.9\n# comment\n\nIN, 0.40\nBR 0.55')).toEqual({ GB: '0.9', IN: '0.4', BR: '0.55' });
    expect(parseMultiplierText('territory,multiplier\nGB,0.9')).toEqual({ GB: '0.9' });
    expect(() => parseMultiplierText('GB=0.9\nGB=1')).toThrow(/listed twice/);
    expect(() => parseMultiplierText('GB=twelve')).toThrow(/line 1: expected a territory and a multiplier/);
    expect(() => parseMultiplierText('GB=0.001\nIN=20')).toThrow(MultiplierCsvError);
    try {
      parseMultiplierText('GB=0.001\nIN=20');
    } catch (error) {
      expect((error as MultiplierCsvError).issues).toEqual(['2 multiplier(s) outside 0.01 to 10']);
    }
    expect(relativeMultipliers({ US: '2', IN: '0.5' }, 'US')).toEqual({ US: 1, IN: 0.25 });
    expect(relativeMultipliers({ IN: '0.5' }, 'US')).toEqual({ US: 1, IN: 0.5 });
  });

  it('cpiRatioSince: latest over the start year', () => {
    expect(cpiRatioSince({ 2020: 100, 2021: 110, 2023: 150 }, 2020)).toBe(1.5);
    expect(cpiRatioSince({ 2021: 110 }, 2020)).toBeUndefined();
    expect(cpiRatioSince(undefined, 2020)).toBeUndefined();
    // A common end year: the territory to 2021 when its base only has data to 2021
    expect(cpiRatioSince({ 2020: 100, 2021: 110, 2023: 150 }, 2020, 2021)).toBe(1.1);
    expect(cpiRatioSince({ 2020: 100, 2023: 150 }, 2020, 2021)).toBeUndefined();
    expect(latestCpiYear({ 2019: 90, 2020: 100, 2022: 120 }, 2020)).toBe(2022);
    expect(latestCpiYear({ 2019: 90 }, 2020)).toBeUndefined();
  });
});

describe('proceeds and consent spec options', () => {
  it('accepts measure, commission (Play) and consent; refuses what does not fit', () => {
    const fixed = { type: 'fixed', prices: { GB: '5' } };
    const ok = parsePricingSpec(
      spec([{ product: playPlan, targets: fixed, measure: 'proceeds', commission: '0.30', consent: { maxIncreaseWithoutConsent: true, billingPeriod: 'P1M', lastIncreaseAt: { GB: '2029-01-01' } } }], {}, { packageName: 'com.example.app' })
    );
    expect(ok.products[0]).toMatchObject({ measure: 'proceeds', commission: '0.3', consent: { billingPeriod: 'P1M' } });
    expect(problems(spec([{ product: appleSub, targets: fixed, commission: '0.15' }]))).toEqual([expect.stringMatching(/commission is Google Play only/)]);
    expect(problems(spec([{ product: appleSub, targets: { type: 'percentOfCurrent', percent: '110' }, measure: 'proceeds' }]))).toEqual([expect.stringMatching(/fixed and strategy targets/)]);
    expect(problems(spec([{ product: playPlan, targets: fixed, commission: '1' }], {}, { packageName: 'com.example.app' }))).toEqual([expect.stringMatching(/fraction/)]);
    expect(problems(spec([{ product: appleSub, targets: fixed, consent: { billingPeriod: 'monthly' } }]))).toEqual([expect.stringMatching(/ISO 8601 period/)]);
    expect(problems(spec([{ product: appleSub, targets: fixed, consent: { lastIncreaseAt: 'yesterday' } }]))).toHaveLength(1);
    // Dates must exist: no month 13, no 30 February (in every date field)
    for (const date of ['2026-13-01', '2026-02-30', '2026-04-31']) {
      expect(problems(spec([{ product: appleSub, targets: fixed, consent: { lastIncreaseAt: date } }]))).toEqual([expect.stringMatching(/must be a real date/)]);
      expect(problems(spec([{ product: appleSub, targets: fixed, consent: { lastIncreaseAt: { GB: date } } }]))).toHaveLength(1);
      expect(problems(spec([{ product: appleSub, targets: fixed, startDate: date }]))).toEqual([expect.stringMatching(/startDate must be a real date/)]);
    }
    expect(problems(spec([{ product: appleSub, targets: fixed, consent: { lastIncreaseAt: '2028-02-29' } }]))).toEqual([]);
  });

  it('accepts freshness limits and the PPP staleness policy', () => {
    const ppp = { type: 'strategy', strategy: 'ppp', base: { territory: 'US', amount: '9.99' } };
    expect(problems(spec([{ product: appleSub, targets: ppp }], { freshness: { maxAgeDays: { ppp: 400, fallbackExchangeRates: 30 }, refuseStale: true } }))).toEqual([]);
    expect(problems(spec([{ product: appleSub, targets: ppp }], { freshness: { maxAgeDays: { nope: 1 } } }))).toHaveLength(1);
    expect(problems(spec([{ product: appleSub, targets: { ...ppp, pppStaleness: { mode: 'inflate', cpi: { IN: '1.2' } } } }]))).toEqual([expect.stringMatching(/needs cpi for the base territory US/)]);
    expect(problems(spec([{ product: appleSub, targets: { ...ppp, strategy: 'direct', pppStaleness: { maxAgeYears: 2 } } }]))).toEqual([expect.stringMatching(/pppStaleness goes with the ppp and ppp-household strategies, or custom/)]);
    expect(problems(spec([{ product: appleSub, targets: { ...ppp, exchangeRatesAsOf: '2030-01-01' } }]))).toEqual([expect.stringMatching(/goes with exchangeRates/)]);
  });
});
