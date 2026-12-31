import { describe, it, expect, vi, beforeEach } from 'vitest';
import { parseOfferSpec } from '@/lib/pricing';

const { getExchangeRates } = vi.hoisted(() => ({ getExchangeRates: vi.fn() }));
vi.mock('@/lib/exchange-rates/client', () => ({ getExchangeRates }));

import { liveRuleRates, withLiveRates } from '../offer-strategy-rates';

const table = (rates: Record<string, number>) => ({ base: 'USD', timestamp: Date.UTC(2030, 0, 2) / 1000, fetchedAt: '2030-01-02T00:00:00Z', rates });

describe('liveRuleRates (PRI-272 review)', () => {
  beforeEach(() => {
    getExchangeRates.mockReset();
  });

  it('leaves out rates outside the strategy range, so they fall back like a missing currency', async () => {
    // Open Exchange Rates lists BTC and the metals: their rates are outside [0.000001, 1e9] units per USD
    getExchangeRates.mockResolvedValue(table({ USD: 1, EUR: 0.92, BTC: 0.0000001, XAU: 0.0000004, IRR: 42000, VEF: 2e12, ZZZ: 1e22 }));
    const live = await liveRuleRates();
    expect(live).toEqual({ exchangeRates: { USD: '1', EUR: '0.92', IRR: '42000' }, exchangeRatesAsOf: '2030-01-02' });
  });

  it('gives a rule rates the offer spec schema accepts', async () => {
    getExchangeRates.mockResolvedValue(table({ USD: 1, GBP: 0.79, BTC: 0.0000001 }));
    const [rule] = await withLiveRates([{ type: 'strategy', strategy: 'ppp', base: { territory: 'GB', amount: '4.99' } }]);
    const spec = parseOfferSpec({
      id: 'example_strategy',
      productRef: { platform: 'apple', type: 'subscription', id: '9000000001' },
      kind: 'apple.promo',
      mode: 'PAY_UP_FRONT',
      duration: 'P1Y',
      periods: 1,
      pricing: rule,
      eligibility: { type: 'apple.developerDetermined' },
      territories: 'all',
      syncWithBase: false,
    });
    expect(spec.pricing).toMatchObject({ exchangeRates: { USD: '1', GBP: '0.79' } });
  });
});
