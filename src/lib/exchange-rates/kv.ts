import { getCloudflareContext } from '@opennextjs/cloudflare';
import { EXCHANGE_RATES_KV_BINDING, type RatesKv } from './snapshot';

/**
 * The EXCHANGE_RATES KV binding of the current Worker request, or null on
 * Node (`npm start`, `next dev` without a binding) and in tests: there is no
 * Cloudflare context there and getCloudflareContext throws.
 */
export function ratesKv(): RatesKv | null {
  try {
    const { env } = getCloudflareContext();
    const kv = (env as unknown as Record<string, unknown>)[EXCHANGE_RATES_KV_BINDING] as Partial<RatesKv> | undefined;
    return kv && typeof kv.get === 'function' && typeof kv.put === 'function' ? (kv as RatesKv) : null;
  } catch {
    return null;
  }
}
