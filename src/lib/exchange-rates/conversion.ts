// The rates a route converts a territory's old-currency price with, when the
// store moved it to a new billing currency (Play AR: ARS -> USD): the day's
// rates (getExchangeRates: the daily snapshot first, then the operator key's
// cached fetch), else the built-in fallback rates. Every conversion names its
// source in the warning it produces.

import { BUILT_IN_CONVERSION_RATES, type ConversionRates } from '@/lib/pricing';
import { getExchangeRates } from './client';

/** Rate tables to convert with, best first: today's rates when they can be read, then the built-in ones */
export async function conversionRates(): Promise<ConversionRates[]> {
  try {
    const data = await getExchangeRates();
    const published = Number.isFinite(data.timestamp) && data.timestamp > 0 ? new Date(data.timestamp * 1000).toISOString().slice(0, 10) : data.fetchedAt.slice(0, 10);
    return [{ rates: data.rates, source: `Open Exchange Rates of ${published}` }, BUILT_IN_CONVERSION_RATES];
  } catch (error) {
    console.warn('Currency conversion: live exchange rates unavailable, using the built-in rates:', error instanceof Error ? error.message : 'unknown error');
    return [BUILT_IN_CONVERSION_RATES];
  }
}
