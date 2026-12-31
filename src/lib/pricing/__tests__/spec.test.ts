import { describe, it, expect } from 'vitest';
import { calculateRegionalPrice, parsePricingSpec, PricingSpecError, specTargets, type PricingSpecProduct, type ProductPriceState } from '@/lib/pricing';

const appleSub = { platform: 'apple', type: 'subscription', id: '1234567890' } as const;
const playPlan = { platform: 'google', type: 'subscription', productId: 'pro', basePlanId: 'annual' } as const;

const spec = (products: unknown[], app: unknown = { bundleId: 'com.example.app' }) => ({ kind: 'pricingkit.spec', schemaVersion: 1, app, products });

function problems(input: unknown): string[] {
  try {
    parsePricingSpec(input);
  } catch (error) {
    if (error instanceof PricingSpecError) return error.issues;
    throw error;
  }
  return [];
}

describe('parsePricingSpec', () => {
  it('refuses a consent.billingPeriod longer than a year (no store bills one)', () => {
    const entry = (billingPeriod: string) => spec([{ product: appleSub, targets: { type: 'percentOfCurrent', percent: '110' }, consent: { billingPeriod } }]);
    expect(problems(entry('P12M'))).toEqual([]);
    expect(problems(entry('P1Y'))).toEqual([]);
    for (const period of ['P2Y', 'P13M', 'P1Y1D', 'P400D']) expect(problems(entry(period)).join('\n'), period).toMatch(/longer than a year/);
  });

  it('accepts fixed and percent targets and normalises amounts', () => {
    const parsed = parsePricingSpec(
      JSON.stringify(
        spec([
          { product: appleSub, targets: { type: 'fixed', prices: { GB: '4.990', US: { amount: '5.99', currency: 'USD' } } }, snap: 'floor', startDate: '2030-06-01' },
        ])
      )
    );
    expect(parsed.products[0].targets).toEqual({ type: 'fixed', prices: { GB: '4.99', US: { amount: '5.99', currency: 'USD' } } });
    expect(
      parsePricingSpec(spec([{ product: playPlan, targets: { type: 'percentOfCurrent', percent: '110.5', territories: ['GB'] } }], { packageName: 'com.example.app' }))
        .products[0].targets
    ).toEqual({ type: 'percentOfCurrent', percent: '110.5', territories: ['GB'] });
  });

  it('refuses malformed specs with the path of each problem', () => {
    expect(problems('{')).toEqual(['not valid JSON']);
    expect(problems({ ...spec([]), kind: 'other' })).toEqual(expect.arrayContaining([expect.stringMatching(/^kind:/)]));
    expect(problems(spec([]))).toEqual([expect.stringMatching(/^products:/)]);
    expect(problems(spec([{ product: appleSub, targets: { type: 'fixed', prices: { GB: 4.99 } } }]))).toEqual([expect.stringMatching(/^products\.0\.targets\.prices\.GB/)]);
    expect(problems(spec([{ product: appleSub, targets: { type: 'fixed', prices: { GB: '-1' } } }]))).toEqual([expect.stringMatching(/must not be negative/)]);
    expect(problems(spec([{ product: appleSub, targets: { type: 'percentOfCurrent', percent: '0' } }]))).toEqual([expect.stringMatching(/above 0/)]);
    expect(problems(spec([{ product: appleSub, targets: { type: 'percentOfCurrent', percent: '1.23456' } }]))).toEqual([expect.stringMatching(/4 decimal places/)]);
    expect(problems(spec([{ product: appleSub, targets: { type: 'fixed', prices: { GB: '1' } }, extra: true }]))).toHaveLength(1);
    expect(problems(spec([{ product: appleSub, targets: { type: 'fixed', prices: { GB: '1' } }, startDate: '1 June' }]))).toEqual([expect.stringMatching(/YYYY-MM-DD/)]);
  });

  it('checks rules across products and the app', () => {
    const fixed = { type: 'fixed', prices: { GB: '1' } };
    expect(problems(spec([{ product: playPlan, targets: fixed }]))).toEqual([expect.stringMatching(/a Google Play product, but the spec is for an app on App Store/)]);
    expect(problems(spec([{ product: appleSub, targets: fixed }, { product: appleSub, targets: fixed }]))).toEqual([expect.stringMatching(/listed twice/)]);
    expect(problems(spec([{ product: { ...appleSub, type: 'inapp' }, targets: fixed }]))).toEqual([expect.stringMatching(/in-app purchase/)]);
    expect(problems(spec([{ product: playPlan, targets: fixed, startDate: '2030-01-01' }], { packageName: 'p' }))).toEqual([expect.stringMatching(/Apple-only/)]);
    expect(problems(spec([{ product: appleSub, targets: { type: 'fixed', prices: {} } }]))).toEqual([expect.stringMatching(/empty/)]);
  });
});

describe('specTargets', () => {
  const state = (product: ProductPriceState['product']): ProductPriceState => ({
    product,
    capturedAt: '2030-01-01T00:00:00Z',
    territories: {
      GB: { territory: 'GB', currency: 'GBP', current: { currency: 'GBP', amount: '4.99' } },
      JP: { territory: 'JP', currency: 'JPY', current: { currency: 'JPY', amount: '650' } },
      US: { territory: 'US', currency: 'USD', current: null },
      DE: { territory: 'DE', currency: 'EUR', current: null, problems: { current: '2 prices share the latest start date' } },
    },
  });

  it('fixed: takes each territory currency from its state unless given', () => {
    const entry: PricingSpecProduct = { product: appleSub, targets: { type: 'fixed', prices: { GB: '5.49', FR: '4.99', CA: { amount: '6.99', currency: 'CAD' } } } };
    const result = specTargets(entry, state(appleSub));
    expect(result.targets).toEqual({ GB: { currency: 'GBP', amount: '5.49' }, CA: { currency: 'CAD', amount: '6.99' } });
    expect(result.skipped).toEqual([expect.objectContaining({ territory: 'FR', reason: 'INVALID_TARGET' })]);
  });

  it('percentOfCurrent: exact on Apple, minor units on Play, skips unreadable and unpriced territories', () => {
    const entry = (product: PricingSpecProduct['product']): PricingSpecProduct => ({ product, targets: { type: 'percentOfCurrent', percent: '110' } });
    const apple = specTargets(entry(appleSub), state(appleSub));
    expect(apple.targets).toEqual({ GB: { currency: 'GBP', amount: '5.489' }, JP: { currency: 'JPY', amount: '715' } });
    expect(apple.skipped.map((s) => `${s.territory}:${s.reason}`)).toEqual(['DE:AMBIGUOUS_STATE', 'US:NOT_CONFIGURED']);

    const play = specTargets(entry(playPlan), state(playPlan));
    expect(play.targets.GB).toEqual({ currency: 'GBP', amount: '5.49' });
    expect(play.targets.JP).toEqual({ currency: 'JPY', amount: '715' });
  });

  it('percentOfCurrent: only the listed territories', () => {
    const result = specTargets({ product: appleSub, targets: { type: 'percentOfCurrent', percent: '90', territories: ['GB', 'FR'] } }, state(appleSub));
    expect(Object.keys(result.targets)).toEqual(['GB']);
    expect(result.targets.GB.amount).toBe('4.491');
    expect(result.skipped).toEqual([expect.objectContaining({ territory: 'FR', reason: 'NOT_CONFIGURED' })]);
  });

  describe('strategy', () => {
    const ppp = (extra: object = {}): PricingSpecProduct['targets'] => ({ type: 'strategy', strategy: 'ppp', base: { territory: 'GB', amount: '4.99' }, ...extra }) as PricingSpecProduct['targets'];

    it('skips a territory whose result is too large to be a price, instead of throwing (PRI-272)', () => {
      // Within the schema's bounds, the most extreme rate ratio (1e15) still overflows what a float prints as a decimal
      const result = specTargets(
        { product: appleSub, targets: ppp({ strategy: 'direct', base: { territory: 'GB', amount: '1000000000' }, territories: ['US', 'JP'], exchangeRates: { GBP: '0.000001', USD: '1', JPY: '1000000000' } }) },
        state(appleSub)
      );
      expect(result.targets.US).toEqual({ currency: 'USD', amount: '1000000000000000' });
      expect(result.targets.JP).toBeUndefined();
      expect(result.skipped).toEqual([expect.objectContaining({ territory: 'JP', reason: 'INVALID_TARGET', detail: expect.stringMatching(/too large to be a price.*base\.amount.*exchangeRates/) })]);
    });

    it('skips it before rounding, so the x9 roundings and local tax skip it too (PRI-272 review)', () => {
      const huge = (extra: object) =>
        ppp({ strategy: 'direct', base: { territory: 'GB', amount: '1000000000' }, territories: ['US', 'JP'], exchangeRates: { GBP: '0.000001', USD: '1', JPY: '1000000000' }, ...extra });
      const tax = { store: 'app-store', regions: {}, taxFactors: { GB: 1.2, US: 1, JP: 1.1 } } as const;
      for (const [label, targets, options] of [
        ['nearest-x9', huge({ rounding: 'nearest-x9' }), {}],
        ['round-up-x9', huge({ rounding: 'round-up-x9' }), {}],
        ['includeLocalTax', huge({ includeLocalTax: true }), { storeRates: tax }],
        ['includeLocalTax + round-up-x9', huge({ includeLocalTax: true, rounding: 'round-up-x9' }), { storeRates: tax }],
      ] as const) {
        const result = specTargets({ product: appleSub, targets }, state(appleSub), options);
        expect(result.targets.JP, label).toBeUndefined();
        expect(result.targets.US, label).toBeDefined();
        expect(result.skipped, label).toEqual([expect.objectContaining({ territory: 'JP', reason: 'INVALID_TARGET', detail: expect.stringMatching(/too large to be a price.*base\.amount.*exchangeRates/) })]);
      }
    });

    it('bounds base.amount and exchangeRates, so a spec error comes before any maths (PRI-272)', () => {
      const entry = (extra: object) => spec([{ product: appleSub, targets: ppp(extra) }]);
      expect(problems(entry({ base: { territory: 'GB', amount: '10000000000000000000000' } })).join('\n')).toMatch(/^products\.0\.targets\.base\.amount: must be at most 1000000000/);
      expect(problems(entry({ base: { territory: 'GB', amount: '1000000000' } }))).toEqual([]);
      expect(problems(entry({ exchangeRates: { USD: '1', XAF: '1000000000', KWD: '0.000001' } }))).toEqual([]);
      expect(problems(entry({ exchangeRates: { XAF: '1000000001' } })).join('\n')).toMatch(/exchangeRates\.XAF: must be from 0\.000001 to 1000000000/);
      expect(problems(entry({ exchangeRates: { KWD: '0.0000009' } })).join('\n')).toMatch(/exchangeRates\.KWD: must be from 0\.000001 to 1000000000/);
    });

    it('spreads the base price with the core strategy, in each territory current currency', () => {
      const result = specTargets({ product: appleSub, targets: ppp() }, state(appleSub));
      // Exactly what calculateRegionalPrice gives (rounding "none" on Apple: snapping picks the price point)
      const expected = (territory: string, currency: string, scale: number) =>
        calculateRegionalPrice(4.99, territory, 'ppp', 'none', undefined, undefined, { [territory]: currency }, undefined, 'GBP', 'GB').rawPrice.toFixed(scale);
      expect(result.targets.GB).toEqual({ currency: 'GBP', amount: '4.99' });
      expect(result.targets.JP).toEqual({ currency: 'JPY', amount: String(Number(expected('JP', 'JPY', 0))) });
      expect(result.targets.US.amount).toBe(String(Number(expected('US', 'USD', 2))));
      expect(result.targets.DE.currency).toBe('EUR');
      expect(result.skipped).toEqual([]);
    });

    it('rounds to price endings on Play by default, and takes the rounding the spec names', () => {
      const play = specTargets({ product: playPlan, targets: ppp() }, state(playPlan));
      expect(play.targets.US.amount).toMatch(/\.99$/);
      const up = specTargets({ product: playPlan, targets: ppp({ rounding: 'none' }) }, state(playPlan));
      expect(up.targets.US.amount).toBe(String(Number(calculateRegionalPrice(4.99, 'US', 'ppp', 'none', undefined, undefined, { US: 'USD' }, undefined, 'GBP', 'GB').rawPrice.toFixed(2))));
    });

    it('takes the x9 roundings (GitHub PR #12): a last minor-unit digit of 9', () => {
      for (const rounding of ['nearest-x9', 'round-up-x9'] as const) {
        const result = specTargets({ product: playPlan, targets: ppp({ rounding }) }, state(playPlan));
        const expected = calculateRegionalPrice(4.99, 'US', 'ppp', rounding, undefined, undefined, { US: 'USD' }, undefined, 'GBP', 'GB').rawPrice;
        expect(result.targets.US.amount, rounding).toBe(String(expected));
        expect(result.targets.US.amount, rounding).toMatch(/\.\d9$/);
        expect(result.targets.JP.amount, rounding).toMatch(/^\d+$/);
      }
      expect(parsePricingSpec(spec([{ product: appleSub, targets: ppp({ rounding: 'round-up-x9' }) }])).products[0].targets).toMatchObject({ rounding: 'round-up-x9' });
      expect(parsePricingSpec(spec([{ product: appleSub, targets: ppp({ rounding: 'nearest-x9' }) }])).products[0].targets).toMatchObject({ rounding: 'nearest-x9' });
      expect(problems(spec([{ product: appleSub, targets: ppp({ rounding: 'nearest-9' }) }]))).toEqual([expect.stringMatching(/^products\.0\.targets\.rounding/)]);
    });

    it('uses the spec exchange rates over the built-in ones, and only the listed territories', () => {
      const direct = (rates?: Record<string, string>) =>
        specTargets({ product: appleSub, targets: ppp({ strategy: 'direct', territories: ['US', 'FR'], ...(rates ? { exchangeRates: rates } : {}) }) }, state(appleSub));
      const withRates = direct({ GBP: '0.5' });
      expect(withRates.targets).toEqual({ US: { currency: 'USD', amount: '9.98' } });
      expect(withRates.skipped).toEqual([expect.objectContaining({ territory: 'FR', reason: 'NOT_CONFIGURED' })]);
      expect(direct().targets.US.amount).not.toBe('9.98');
    });

    it('skips territories it cannot price, and everything when the base currency is unknown', () => {
      const odd: ProductPriceState = { ...state(appleSub), territories: { ...state(appleSub).territories, XX: { territory: 'XX', currency: 'XXX', current: null } } };
      const result = specTargets({ product: appleSub, targets: ppp({ strategy: 'direct' }) }, odd);
      expect(result.skipped).toEqual([expect.objectContaining({ territory: 'XX', reason: 'INVALID_TARGET', detail: expect.stringMatching(/exchange rate/) })]);
      const noBase = specTargets({ product: appleSub, targets: ppp({ base: { territory: 'FR', amount: '4.99' }, territories: ['GB'] }) }, state(appleSub));
      expect(noBase.targets).toEqual({});
      expect(noBase.skipped).toEqual([expect.objectContaining({ territory: 'GB', reason: 'INVALID_TARGET', detail: expect.stringMatching(/give base\.currency/) })]);
      const given = specTargets({ product: appleSub, targets: ppp({ base: { territory: 'FR', amount: '4.99', currency: 'EUR' }, territories: ['GB'] }) }, state(appleSub));
      expect(Object.keys(given.targets)).toEqual(['GB']);
    });

    describe('ppp-household (PRI-260)', () => {
      const household = (extra: object = {}) => ppp({ strategy: 'ppp-household', ...extra });
      const withAr = (): ProductPriceState => ({
        ...state(appleSub),
        territories: { ...state(appleSub).territories, AR: { territory: 'AR', currency: 'USD', current: { currency: 'USD', amount: '2.99' } }, TW: { territory: 'TW', currency: 'TWD', current: { currency: 'TWD', amount: '150' } } },
      });
      const now = new Date('2026-06-01T00:00:00Z');

      it('parses, and prices each territory as calculateRegionalPrice does with the household index', () => {
        expect(parsePricingSpec(spec([{ product: appleSub, targets: household({ pppStaleness: { mode: 'cap' } }) }])).products[0].targets).toMatchObject({ strategy: 'ppp-household', pppStaleness: { mode: 'cap' } });
        const result = specTargets({ product: appleSub, targets: household({ territories: ['GB', 'JP'] }) }, state(appleSub), { now });
        const expected = calculateRegionalPrice(4.99, 'JP', 'ppp-household', 'none', undefined, undefined, { JP: 'JPY' }, undefined, 'GBP', 'GB').rawPrice;
        expect(result.targets.JP).toEqual({ currency: 'JPY', amount: String(Math.round(expected)) });
        expect(result.targets.JP).not.toEqual(specTargets({ product: appleSub, targets: ppp({ territories: ['GB', 'JP'] }) }, state(appleSub), { now }).targets.JP);
        expect(result.warnings).toBeUndefined();
      });

      it("judges each territory by its own figure's year: an old one is priced anyway with a warning (cap), or inflated by CPI", () => {
        const capped = specTargets({ product: appleSub, targets: household({ territories: ['GB', 'AR'] }) }, withAr(), { now });
        expect(Object.keys(capped.targets)).toEqual(['AR', 'GB']);
        expect(capped.pppPastLimit).toEqual(['AR']);
        expect(capped.warnings).toEqual([{ territory: 'AR', message: expect.stringMatching(/^PPP data from 2021 is 5 years old .*; priced with it anyway \(no skips\)$/) }]);
        const inflated = specTargets({ product: appleSub, targets: household({ territories: ['GB', 'AR'], pppStaleness: { mode: 'inflate', cpi: { AR: '3', GB: '1.5' } } }) }, withAr(), { now });
        expect(inflated.pppPastLimit).toBeUndefined();
        expect(Number(inflated.targets.AR.amount)).toBeCloseTo(2 * Number(capped.targets.AR.amount), 1);
      });

      describe('inflate with CPI levels by year (PRI-270)', () => {
        const withQa = (): ProductPriceState => ({ ...withAr(), territories: { ...withAr().territories, QA: { territory: 'QA', currency: 'QAR', current: { currency: 'QAR', amount: '18' } } } });
        const capped = () => specTargets({ product: appleSub, targets: household({ territories: ['GB', 'AR'] }) }, withAr(), { now });

        it("compares a territory (AR, 2021 data) and a 2025 base over the territory's own years", () => {
          const cpi = { AR: { '2021': '100', '2026': '300' }, GB: { '2021': '100', '2025': '120', '2026': '125' } };
          const result = specTargets({ product: appleSub, targets: household({ territories: ['GB', 'AR'], pppStaleness: { mode: 'inflate', cpi } }) }, withAr(), { now });
          expect(result.pppPastLimit).toBeUndefined();
          // (300 / 100) / (125 / 100) = 2.4; the base's 2025 -> 2026 ratio alone (as ratios read from the docs gave) would be 2.88
          expect(Number(result.targets.AR.amount)).toBeCloseTo(2.4 * Number(capped().targets.AR.amount), 1);
          expect(result.warnings).toEqual([{ territory: 'AR', message: 'PPP data from 2021 inflated by relative CPI x2.4000 (CPI 2021 to 2026)' }]);
          expect(result.targets.GB).toEqual(capped().targets.GB);
        });

        it('ends at the earlier of the two latest years, and a missing data year is past the limit (priced anyway)', () => {
          const shorter = { AR: { '2021': '100', '2025': '250', '2026': '300' }, GB: { '2021': '100', '2025': '125' } };
          const result = specTargets({ product: appleSub, targets: household({ territories: ['GB', 'AR'], pppStaleness: { mode: 'inflate', cpi: shorter } }) }, withAr(), { now });
          expect(Number(result.targets.AR.amount)).toBeCloseTo(2 * Number(capped().targets.AR.amount), 1);
          const noYear = { AR: { '2022': '100', '2026': '300' }, GB: { '2021': '100', '2026': '125' } };
          const missing = specTargets({ product: appleSub, targets: household({ territories: ['GB', 'AR'], pppStaleness: { mode: 'inflate', cpi: noYear } }) }, withAr(), { now });
          expect(missing.pppPastLimit).toEqual(['AR']);
          expect(missing.targets.AR).toEqual(capped().targets.AR);
        });

        it('no year after the data year (territory or base) is past the limit, never inflated by x1', () => {
          for (const cpi of [
            { AR: { '2021': '100' }, GB: { '2021': '100', '2026': '125' } },
            { AR: { '2021': '100', '2026': '300' }, GB: { '2021': '100' } },
          ]) {
            const result = specTargets({ product: appleSub, targets: household({ territories: ['GB', 'AR'], pppStaleness: { mode: 'inflate', cpi } }) }, withAr(), { now });
            expect(result.pppPastLimit, JSON.stringify(cpi)).toEqual(['AR']);
            expect(result.targets.AR).toEqual(capped().targets.AR);
            expect(result.warnings).toEqual([{ territory: 'AR', message: expect.stringMatching(/don't cover 2021 and a later year for AR and the base territory GB; priced with it anyway/) }]);
          }
        });

        it('refuses ratios when the stale territories have different data years, naming them; levels price them', () => {
          const targets = (cpi: object) => household({ territories: ['GB', 'AR', 'QA'], pppStaleness: { mode: 'inflate', maxAgeYears: 1, cpi } });
          let error: unknown;
          try {
            specTargets({ product: appleSub, targets: targets({ AR: '3', QA: '1.1', GB: '1.2' }) }, withQa(), { now });
          } catch (e) {
            error = e;
          }
          expect(error).toBeInstanceOf(PricingSpecError);
          expect((error as PricingSpecError).code).toBe('INVALID_SPEC');
          expect((error as PricingSpecError).issues).toEqual([expect.stringMatching(/2021 \(AR\) and 2024 \(QA\).*CPI levels by year/)]);
          const levels = targets({ AR: { '2021': '100', '2026': '300' }, QA: { '2024': '100', '2026': '104' }, GB: { '2021': '100', '2024': '115', '2026': '125' } });
          const result = specTargets({ product: appleSub, targets: levels }, withQa(), { now });
          expect(result.pppPastLimit).toBeUndefined();
          expect(result.warnings?.map((w) => w.territory)).toEqual(['AR', 'QA']);
        });

        it('parses levels by year, and refuses a table mixing both forms, bad years and a base without CPI', () => {
          const parsed = parsePricingSpec(spec([{ product: appleSub, targets: household({ pppStaleness: { mode: 'inflate', cpi: { AR: { '2021': '100.0', '2026': '300' }, GB: { '2021': '100', '2026': '125' } } } }) }]));
          expect(parsed.products[0].targets).toMatchObject({ pppStaleness: { cpi: { AR: { '2021': '100', '2026': '300' } } } });
          expect(problems(spec([{ product: appleSub, targets: household({ pppStaleness: { mode: 'inflate', cpi: { AR: { '2021': '100' }, GB: '1.2' } } }) }]))).toEqual([
            expect.stringMatching(/pppStaleness\.cpi: give CPI ratios for every territory or CPI levels by year for every territory/),
          ]);
          expect(problems(spec([{ product: appleSub, targets: household({ pppStaleness: { mode: 'inflate', cpi: { GB: { '21': '100' } } } }) }])).join('\n')).toMatch(/year/);
          expect(problems(spec([{ product: appleSub, targets: household({ pppStaleness: { mode: 'inflate', cpi: { GB: {} } } }) }])).join('\n')).toMatch(/at least one year/);
          expect(problems(spec([{ product: appleSub, targets: household({ pppStaleness: { mode: 'inflate', cpi: { AR: { '2021': '100' } } } }) }]))).toEqual([expect.stringMatching(/needs cpi for the base territory GB/)]);
        });
      });

      it('a territory with no household figure is priced with the default multiplier and a warning, never skipped', () => {
        const result = specTargets({ product: appleSub, targets: household({ territories: ['GB', 'TW'] }) }, withAr(), { now });
        expect(result.targets.TW).toBeDefined();
        expect(result.skipped).toEqual([]);
        expect(result.warnings).toEqual([{ territory: 'TW', message: expect.stringMatching(/^no household consumption PPP figure in the built-in index; the default multiplier 0\.5 was used/) }]);
      });
    });

    it('parses strategy targets and refuses what the core cannot price', () => {
      expect(parsePricingSpec(spec([{ product: appleSub, targets: ppp({ rounding: 'nearest-99', exchangeRates: { EUR: '0.920' } }) }])).products[0].targets).toEqual({
        type: 'strategy',
        strategy: 'ppp',
        base: { territory: 'GB', amount: '4.99' },
        rounding: 'nearest-99',
        exchangeRates: { EUR: '0.92' },
      });
      expect(problems(spec([{ product: appleSub, targets: ppp({ strategy: 'bigmac', pppStaleness: { mode: 'cap' } }) }]))).toEqual([expect.stringMatching(/pppStaleness goes with the ppp and ppp-household strategies/)]);
      // custom needs its multiplier table
      expect(problems(spec([{ product: appleSub, targets: ppp({ strategy: 'custom' }) }]))).toEqual([expect.stringMatching(/^products\.0\.targets\.multipliers: the custom strategy needs "multipliers"/)]);
      expect(problems(spec([{ product: appleSub, targets: ppp({ rounding: 'nearest-tier' }) }]))).toEqual([expect.stringMatching(/^products\.0\.targets\.rounding/)]);
      expect(problems(spec([{ product: appleSub, targets: ppp({ base: { territory: 'GB', amount: '0' } }) }]))).toEqual([expect.stringMatching(/above 0/)]);
      expect(problems(spec([{ product: appleSub, targets: ppp({ base: { territory: 'GBR', amount: '1' } }) }]))).toEqual([expect.stringMatching(/alpha-2/)]);
      expect(problems(spec([{ product: appleSub, targets: ppp({ exchangeRates: { EUR: 0.9 } }) }]))).toHaveLength(1);
    });
  });
});
