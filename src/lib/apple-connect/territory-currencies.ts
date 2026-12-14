// The currency App Store Connect bills each territory in
// (GET /v1/territories, `currency` attribute), for when a price point read
// came back without its territory's currency.

import type { AppleConnection, AppleTerritory } from './types';
import { appleListAll } from './pagination';
import type { RequestContext } from '../utils/request-budget';
import { toApiError } from '../utils/api-error';

/** alpha-3 territory ID -> currency, as Apple's territory resources report it */
export async function listTerritoryCurrencies(
  connection: AppleConnection,
  ctx: RequestContext = {}
): Promise<Map<string, string>> {
  try {
    const { data } = await appleListAll<Partial<AppleTerritory>>(connection, '/territories', {
      queryParams: { 'fields[territories]': 'currency', limit: '200' },
      budget: ctx.budget,
    });
    const currencies = new Map<string, string>();
    for (const territory of data) {
      const currency = territory.attributes?.currency;
      if (territory.id && typeof currency === 'string' && currency) currencies.set(territory.id, currency);
    }
    return currencies;
  } catch (error) {
    throw toApiError(error, 'apple');
  }
}
