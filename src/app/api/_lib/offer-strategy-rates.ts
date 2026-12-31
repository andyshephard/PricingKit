// Strategy-priced offers from the web (PRI-257): the plan routes give a
// strategy rule the operator's exchange rates (getExchangeRates: the daily
// snapshot, else the operator key and its caches), as the bulk pricing
// modals use them, recorded in the rule as its `exchangeRates` with their
// publication date (only rates within STRATEGY_EXCHANGE_RATE_RANGE). A currency they lack, or no rates at all (no operator
// key), falls back as in a CLI plan: the built-in fallback table, then the
// store's own conversion; nothing is priced at a rate of 1.

import { getExchangeRates } from '@/lib/exchange-rates/client';
import { decimalFromNumber, normalizeDecimal, STRATEGY_EXCHANGE_RATE_RANGE, strategyExchangeRateInRange } from '@/lib/pricing';

interface RuleWithRates {
  type: string;
  exchangeRates?: Record<string, string>;
  exchangeRatesAsOf?: string;
}

/** The operator's rates as a rule's exchangeRates (units per USD), or undefined when there are none */
export async function liveRuleRates(): Promise<{ exchangeRates: Record<string, string>; exchangeRatesAsOf: string } | undefined> {
  try {
    const data = await getExchangeRates();
    if (data.base !== 'USD') return undefined;
    const exchangeRates: Record<string, string> = {};
    for (const [currency, rate] of Object.entries(data.rates)) {
      if (!/^[A-Z]{3}$/.test(currency) || typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) continue;
      // Only rates a strategy rule accepts (PRI-272): the operator's table also lists BTC and the metals, and
      // one rate outside the range would fail every plan; a currency left out falls back like a missing one.
      // Checked on the number first: decimalFromNumber can't print 1e21 and above
      if (rate < Number(STRATEGY_EXCHANGE_RATE_RANGE[0]) || rate > Number(STRATEGY_EXCHANGE_RATE_RANGE[1])) continue;
      const decimal = normalizeDecimal(decimalFromNumber(rate, 9));
      if (Number(decimal) > 0 && strategyExchangeRateInRange(decimal)) exchangeRates[currency] = decimal;
    }
    if (!exchangeRates.USD) exchangeRates.USD = '1';
    const published = Number.isFinite(data.timestamp) && data.timestamp > 0 ? new Date(data.timestamp * 1000) : new Date(data.fetchedAt);
    if (Number.isNaN(published.getTime())) return undefined;
    return { exchangeRates, exchangeRatesAsOf: published.toISOString().slice(0, 10) };
  } catch (error) {
    // No operator key or no data: the built-in fallback rates apply (the plan's warnings and freshness say so)
    console.error('Offer strategy pricing without live exchange rates:', error instanceof Error ? error.name : 'error');
    return undefined;
  }
}

/** Strategy rules among `rules` that name no rates of their own get the operator's (read once); other rules are returned as they are */
export async function withLiveRates<T extends RuleWithRates>(rules: T[]): Promise<T[]> {
  if (!rules.some((r) => r.type === 'strategy' && !r.exchangeRates)) return rules;
  const live = await liveRuleRates();
  if (!live) return rules;
  return rules.map((r) => (r.type === 'strategy' && !r.exchangeRates ? { ...r, ...live } : r));
}
