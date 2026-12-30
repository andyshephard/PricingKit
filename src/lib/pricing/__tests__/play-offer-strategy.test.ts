// Google Play offer phases priced by a strategy (PRI-257), and the optional
// rounding on percentOfCurrent / fixed: targets from the strategy (or the
// rounded percentage), made Play prices by convertRegionPrices (`snapped`),
// then the usual phase rules (below the base, Play price ranges, deviation).
import { describe, it, expect } from 'vitest';
import { derivePlayPhasePrices, planPlayOfferChanges, playPercentTargets, type ProductPriceState, type ProductRef } from '..';

const product: ProductRef = { platform: 'google', type: 'subscription', productId: 'com.example.pro', basePlanId: 'annual' };
const year = { duration: 'P1Y', recurrenceCount: 1 };
const now = new Date('2030-01-01T00:00:00Z');

function base(territories: Record<string, [currency: string, amount: string]>): ProductPriceState {
  return {
    product,
    capturedAt: '2030-01-01T00:00:00Z',
    territories: Object.fromEntries(Object.entries(territories).map(([t, [currency, amount]]) => [t, { territory: t, currency, current: { currency, amount } }])),
  };
}

const state = base({ GB: ['GBP', '49.99'], US: ['USD', '59.99'], JP: ['JPY', '1000'] });
const direct = { type: 'strategy', strategy: 'direct', base: { territory: 'GB', amount: '30' }, exchangeRates: { GBP: '0.8', JPY: '150' } } as const;
/** Play's price for each target: the target as given (convertRegionPrices keeps a valid amount) */
const asGiven = (targets: Record<string, { currency: string; amount: string }>) => ({ resolved: targets, unresolved: {} });

describe('Play offer phases with strategy pricing', () => {
  it('targets each region from the strategy (Play default rounding nearest-99) and prices it at Play\'s price', () => {
    const targets = playPercentTargets({ pricing: direct, phase: year, billingPeriod: 'P1Y', base: state, territories: ['GB', 'US'], now });
    // GB: 30 -> 29.99; US: 30 / 0.8 = 37.50 -> 37.99
    expect(targets).toEqual({ GB: { currency: 'GBP', amount: '29.99' }, US: { currency: 'USD', amount: '37.99' } });
    const rows = derivePlayPhasePrices({ pricing: direct, phase: year, billingPeriod: 'P1Y', base: state, territories: ['GB', 'US'], snapped: asGiven(targets), now });
    expect(rows.map((r) => [r.region, r.ok, r.offerPrice, r.exactTarget])).toEqual([
      ['GB', true, '29.99', '29.99'],
      ['US', true, '37.99', '37.99'],
    ]);
  });

  it('takes the highest Play price below the base when the strategy price is not below it (never a skip)', () => {
    const targets = playPercentTargets({ pricing: direct, phase: year, billingPeriod: 'P1Y', base: state, territories: ['JP'], now });
    // 30 / 0.8 x 150 = 5625 -> 5590 (nearest-99 for yen), not below 1000: 999
    expect(targets.JP).toEqual({ currency: 'JPY', amount: '5590' });
    const [jp] = derivePlayPhasePrices({ pricing: direct, phase: year, billingPeriod: 'P1Y', base: state, territories: ['JP'], snapped: asGiven(targets), now });
    expect(jp).toMatchObject({ ok: true, offerPrice: '999' });
    expect(jp.flags.map((f) => f.code)).toContain('NOT_BELOW_CURRENT');
  });

  it('flags a region the strategy cannot price, never a 1.0', () => {
    const odd = base({ GB: ['GBP', '49.99'], XX: ['XXX', '9'] });
    const targets = playPercentTargets({ pricing: direct, phase: year, billingPeriod: 'P1Y', base: odd, territories: ['XX'], now });
    expect(targets).toEqual({});
    const [xx] = derivePlayPhasePrices({ pricing: direct, phase: year, billingPeriod: 'P1Y', base: odd, territories: ['XX'], snapped: asGiven(targets), now });
    expect(xx.ok).toBe(false);
    expect(xx.flags).toEqual([expect.objectContaining({ code: 'NO_STRATEGY_PRICE', severity: 'error', message: expect.stringMatching(/exchange rate/i) })]);
  });

  it('plans a strategy offer with its strategy summary and the snap note', () => {
    const plan = planPlayOfferChanges({
      app: { packageName: 'com.example.app' },
      createdAt: '2030-01-01T00:00:00Z',
      id: 'p',
      inputs: [
        {
          spec: {
            id: 'strategy-offer',
            productRef: product,
            kind: 'play.offer',
            mode: 'PAY_UP_FRONT',
            duration: 'P1Y',
            periods: 1,
            pricing: direct,
            eligibility: { type: 'play.targeting', rule: 'developerDetermined' },
            territories: ['GB', 'US'],
            syncWithBase: false,
          } as never,
          billingPeriod: 'P1Y',
          base: state,
          existing: [],
          snapped: asGiven({ GB: { currency: 'GBP', amount: '29.99' }, US: { currency: 'USD', amount: '37.99' } }),
          regionsVersion: '2025/03',
          now,
        },
      ],
    });
    const entry = plan.entries[0];
    expect(entry.action).toBe('create');
    expect(entry.strategy).toMatchObject({ strategy: 'direct', base: { territory: 'GB', amount: '30' }, referenceData: ['exchangeRates'] });
    expect(entry.warnings.join('\n')).toMatch(/Play has no price ladder/);
  });
});

describe('Play offer phases: optional rounding on percentOfCurrent and fixed', () => {
  const percent = { type: 'percentOfCurrent', percent: '61', snap: 'nearest' } as const;

  it('leaves rules without rounding (or with "none") as before', () => {
    const plain = playPercentTargets({ pricing: percent, phase: year, billingPeriod: 'P1Y', base: state, territories: ['US'] });
    expect(plain).toEqual({ US: { currency: 'USD', amount: '36.5939' } });
    expect(playPercentTargets({ pricing: { ...percent, rounding: 'none' }, phase: year, billingPeriod: 'P1Y', base: state, territories: ['US'] })).toEqual(plain);
  });

  it('asks Play for the rounded target and measures the deviation against it', () => {
    const pricing = { ...percent, rounding: 'round-up' } as const;
    const targets = playPercentTargets({ pricing, phase: year, billingPeriod: 'P1Y', base: state, territories: ['US'] });
    expect(targets).toEqual({ US: { currency: 'USD', amount: '36.99' } });
    const [us] = derivePlayPhasePrices({ pricing, phase: year, billingPeriod: 'P1Y', base: state, territories: ['US'], snapped: asGiven(targets) });
    expect(us).toMatchObject({ ok: true, exactTarget: '36.5939', roundedTarget: '36.99', offerPrice: '36.99', deviation: '0' });
  });

  it('rounds a fixed price before the range check', () => {
    const [plain] = derivePlayPhasePrices({ pricing: { type: 'fixed', prices: { US: '37.5' } }, phase: year, billingPeriod: 'P1Y', base: state, territories: 'all' });
    expect(plain.offerPrice).toBe('37.5');
    const [rounded] = derivePlayPhasePrices({ pricing: { type: 'fixed', prices: { US: '37.5' }, rounding: 'round-up' }, phase: year, billingPeriod: 'P1Y', base: state, territories: 'all' });
    expect(rounded.offerPrice).toBe('37.99');
  });
});
