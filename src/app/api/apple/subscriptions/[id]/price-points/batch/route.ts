import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireAppleAuth } from '@/middleware/auth';
import { listSubscriptionPricePointsByTerritory, type TerritoryPricePoint } from '@/lib/apple-connect/price-points';
import { appleErrorResponse, getAppleErrorMessage } from '../../../../_lib/error-response';
import { alpha2ToAlpha3, getCurrencyForTerritory } from '@/lib/apple-connect/territories';
import { listTerritoryCurrencies } from '@/lib/apple-connect/territory-currencies';
import { assertSubscriptionInApp } from '@/lib/apple-connect/ownership';
import { appleInternalIdSchema, regionCodeSchema } from '@/lib/validation';
import { executeWithRateLimit, RateLimitError } from '@/lib/utils/rate-limit';
import { getErrorStatus } from '@/lib/utils/api-error';
import { createNdjsonStream, NDJSON_HEADERS } from '@/lib/utils/ndjson-stream';
import { isBudgetExceeded, RequestBudget } from '@/lib/utils/request-budget';
import { rejectCrossSite, readJsonBody, LARGE_BODY_LIMIT } from '@/lib/request-guard';
import { getExchangeRates, type ExchangeRatesData } from '@/lib/exchange-rates/client';
import { subscriptionStoreRates } from '@/lib/apple-connect/store-rates';
import {
  convertAmount,
  decimalFromNumber,
  decimalToNumber,
  describeConversion,
  exchangeRateFor,
  exchangeRateSourceLabel,
  type ExchangeRateOptions,
  type StoreExchangeRates,
} from '@/lib/pricing';

const batchSchema = z.object({
  territories: z.record(
    regionCodeSchema,
    z.object({
      targetPrice: z.number().positive(),
      currency: z.string().min(1),
    })
  ),
});

// POST /api/apple/subscriptions/[id]/price-points/batch
// Resolves the closest Apple price point for each territory server-side. When
// the price points come back without their territory's currency, it is taken
// from Apple's territory list (GET /v1/territories, read at most once per
// request with the run's budget), else PricingKit's territory table, else the
// review's own currency, and the territory carries a warning naming the source.
// A territory Apple now bills in another currency than the review priced it in
// is converted, never skipped (board decision 2026-12-14): the reviewed price
// goes into the live currency at the day's exchange rates (getExchangeRates,
// snapshot first), else the App Store's own conversion (its price
// equalizations, read at most once, only when a currency has no live rate),
// else PricingKit's built-in fallback rates, then snaps in the live currency,
// with a CURRENCY_CONVERTED warning naming both currencies, the rate and its
// source. Only with no rate anywhere is it skipped (CURRENCY_MISMATCH).
// Warnings are in `warnings` / `warningCodes`. The client compares each
// `tierPrice` with its review.
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const crossSite = rejectCrossSite(request);
  if (crossSite) return crossSite;
  try {
    const auth = requireAppleAuth(request);
    if (!auth.ok) return auth.response;
    const { connection } = auth;

    const { id } = await params;
    // Only a numeric subscription ID reaches the App Store Connect path
    if (!appleInternalIdSchema.safeParse(id).success) {
      return NextResponse.json({ error: 'Use the numeric App Store Connect subscription ID' }, { status: 400 });
    }

    const read = await readJsonBody(request, LARGE_BODY_LIMIT);
    if (!read.ok) return read.response;
    const body = read.body;

    const result = batchSchema.safeParse(body);
    if (!result.success) {
      return NextResponse.json(
        { error: 'Invalid request body', details: result.error.issues },
        { status: 400 }
      );
    }

    const { territories } = result.data;
    const entries = Object.entries(territories);

    if (entries.length === 0) {
      return NextResponse.json(
        { error: 'No territories provided' },
        { status: 400 }
      );
    }

    const { stream, writer } = createNdjsonStream();

    const subscriptionId = id;
    // One budget for the whole run (Apple allows ~3600 requests/hour per key)
    const ctx = { budget: new RequestBudget() };
    // API keys reach every app of a team: refuse another app's subscription
    await assertSubscriptionInApp(connection, subscriptionId, ctx);

    (async () => {
      try {
        const resolved: Record<string, { pricePointId: string; tierPrice: number; customerPrice: string; currency: string }> = {};
        const skipped: string[] = [];
        // Why each skipped territory couldn't be resolved
        const skippedReasons: Record<string, string> = {};
        // Machine-readable reason, where there is one (CURRENCY_MISMATCH)
        const skippedCodes: Record<string, string> = {};
        // Territories resolved with a caveat: whose currency came from elsewhere
        const warnings: Record<string, string> = {};
        // CURRENCY_FROM_APPLE_TERRITORY | CURRENCY_FROM_TERRITORY_TABLE | CURRENCY_FROM_REVIEW | CURRENCY_CONVERTED
        const warningCodes: Record<string, string> = {};

        // Apple's territory list, read once and only if a ladder lacks its currency.
        // Auth failures abort the run; anything else (a spent budget included)
        // falls back to the table.
        let territoryCurrencies: Promise<Map<string, string> | null> | undefined;
        const appleTerritoryCurrencies = () =>
          (territoryCurrencies ??= listTerritoryCurrencies(connection, ctx).catch((error) => {
            const status = getErrorStatus(error);
            if (status === 401 || status === 403) throw error;
            console.error('Error reading Apple territory currencies:', getAppleErrorMessage(error, 'failed'));
            return null;
          }));

        const fillInCurrency = async (territoryCode: string, reviewCurrency: string) => {
          const alpha3 = alpha2ToAlpha3(territoryCode) || territoryCode;
          const unreported = `Apple didn't report ${territoryCode}'s currency with its price points`;
          const fromApple = await appleTerritoryCurrencies();
          const appleCurrency = fromApple?.get(alpha3);
          if (appleCurrency) {
            return {
              currency: appleCurrency,
              code: 'CURRENCY_FROM_APPLE_TERRITORY',
              message: `${unreported}; priced in ${appleCurrency}, the currency Apple's territory list gives for ${territoryCode}`,
            };
          }
          const tableCurrency = getCurrencyForTerritory(alpha3);
          const appleSilence = fromApple
            ? `Apple's territory list doesn't name ${territoryCode}`
            : `its territory list couldn't be read`;
          if (tableCurrency && tableCurrency !== reviewCurrency) {
            // Only PricingKit's table disagrees with the review, whose currency came from the
            // subscription's live price: trust the review, never convert or skip on the table's word
            return {
              currency: reviewCurrency,
              code: 'CURRENCY_FROM_REVIEW',
              message: `${unreported} and ${appleSilence}; priced in ${reviewCurrency}, the review's currency (from the subscription's live price), not ${tableCurrency}, the currency PricingKit's territory table gives for ${territoryCode}`,
            };
          }
          if (tableCurrency) {
            return {
              currency: tableCurrency,
              code: 'CURRENCY_FROM_TERRITORY_TABLE',
              message: `${unreported} and ${appleSilence}; priced in ${tableCurrency}, the currency PricingKit's territory table gives for ${territoryCode}`,
            };
          }
          return {
            currency: reviewCurrency,
            code: 'CURRENCY_FROM_REVIEW',
            message: `${unreported}, and neither Apple's territory list nor PricingKit's territory table names one; priced in ${reviewCurrency}, the review's currency`,
          };
        };

        const skip = (territoryCode: string, reason: string, code?: string) => {
          skipped.push(territoryCode);
          skippedReasons[territoryCode] = reason;
          if (code) skippedCodes[territoryCode] = code;
        };
        // The day's exchange rates, read once and only if a territory needs converting
        let liveRates: Promise<ExchangeRatesData | undefined> | undefined;
        const readLiveRates = () =>
          (liveRates ??= getExchangeRates().catch((error) => {
            console.warn('Price points: no live exchange rates:', error instanceof Error ? error.name : 'unknown error');
            return undefined;
          }));
        // The App Store's own conversion, read once and only if a currency has no live rate.
        // Auth failures abort the run; anything else (a spent budget included) leaves the fallback rates.
        let appleRates: Promise<StoreExchangeRates | undefined> | undefined;
        const readAppleRates = () =>
          (appleRates ??= subscriptionStoreRates(connection, subscriptionId, ctx).catch((error) => {
            const status = getErrorStatus(error);
            if (status === 401 || status === 403) throw error;
            console.error('Error reading the App Store conversion:', getAppleErrorMessage(error, 'failed'));
            return undefined;
          }));
        /** `amount` in `from` converted into `to` (live, else Apple's conversion, else the fallback rates), or undefined (no rate anywhere) */
        const convert = async (territoryCode: string, amount: number, from: string, to: string) => {
          const live = await readLiveRates();
          const hasLive = (c: string) => c === 'USD' || (live?.rates[c] ?? 0) > 0;
          const store = hasLive(from) && hasLive(to) ? undefined : await readAppleRates();
          const options: ExchangeRateOptions = store ? { store } : {};
          const fromRate = exchangeRateFor(from, undefined, live, options);
          const toRate = exchangeRateFor(to, territoryCode, live, options);
          if (!fromRate || !toRate) return undefined;
          const used = [
            { currency: from, ...fromRate },
            { currency: to, ...toRate },
          ].filter((r) => r.currency !== 'USD');
          const source = [
            ...(used.some((r) => r.source === 'live') && live ? [`exchange rates of ${new Date(live.timestamp * 1000).toISOString().slice(0, 10)}`] : []),
            ...used.filter((r) => r.source !== 'live').map((r) => `no live exchange rate for ${r.currency}; ${exchangeRateSourceLabel(r.source, options)}`),
          ].join('; ');
          return convertAmount(decimalFromNumber(amount, 8), from, to, [{ rates: { [from]: fromRate.rate, [to]: toRate.rate }, source }]);
        };

        // Build tasks — one per territory. A failed lookup skips that territory
        // with its reason; auth failures abort the whole run.
        const tasks = entries.map(
          ([territoryCode, { targetPrice, currency }]) =>
            async () => {
              const alpha3 = alpha2ToAlpha3(territoryCode) || territoryCode;

              try {
                // One territory per read, so a failure skips only that territory;
                // the territory relationship carries its live currency
                const ladders = await listSubscriptionPricePointsByTerritory(connection, subscriptionId, [alpha3], ctx);
                const pricePoints: TerritoryPricePoint[] = ladders.get(alpha3) ?? [];
                return { territoryCode, targetPrice, currency, pricePoints, error: undefined };
              } catch (error) {
                const status = getErrorStatus(error);
                // Auth failures and a spent budget abort the run instead of skipping every territory
                if (status === 401 || status === 403 || isBudgetExceeded(error)) throw error;
                return {
                  territoryCode,
                  targetPrice,
                  currency,
                  pricePoints: [] as TerritoryPricePoint[],
                  error: getAppleErrorMessage(error, 'Failed to fetch price points'),
                };
              }
            }
        );

        const results = await executeWithRateLimit(tasks, {
          concurrency: 3,
          delayBetweenBatches: 300,
          maxRetries: 3,
          retryDelay: 2000,
          onProgress: (completed, total) =>
            writer.progress(completed, total, 'resolve'),
        });

        // Find the closest price point for each territory
        for (const { territoryCode, targetPrice, currency, pricePoints, error } of results) {
          if (error) {
            skip(territoryCode, error);
            continue;
          }
          if (!pricePoints || pricePoints.length === 0) {
            skip(territoryCode, `No Apple price points available for ${territoryCode} (${currency})`);
            continue;
          }
          let liveCurrency = pricePoints[0].currency;
          let candidates = pricePoints;
          let warning: { code: string; message: string } | undefined;
          if (!liveCurrency || pricePoints.some((pp) => pp.currency !== liveCurrency)) {
            const filled = await fillInCurrency(territoryCode, currency);
            liveCurrency = filled.currency;
            warning = filled;
            // Never snap to a point Apple did label with another currency
            candidates = pricePoints.filter((pp) => !pp.currency || pp.currency === liveCurrency);
          }
          let target = targetPrice;
          if (liveCurrency !== currency) {
            // Apple bills the territory in another currency than the review
            // priced it in: convert the reviewed price, snap in the live currency, and say so
            const conversion = await convert(territoryCode, targetPrice, currency, liveCurrency);
            if (!conversion) {
              skip(
                territoryCode,
                `${territoryCode} is billed in ${liveCurrency} now, but the review priced it in ${currency}, and no exchange rate from ${currency} to ${liveCurrency} was found in the live exchange rates, the App Store's price equalizations or PricingKit's built-in fallback rates`,
                'CURRENCY_MISMATCH'
              );
              continue;
            }
            target = decimalToNumber(conversion.converted);
            const message = `${territoryCode} is billed in ${liveCurrency} now, not ${currency} as reviewed: ${describeConversion(conversion)}, then snapped to Apple's nearest ${liveCurrency} price point`;
            warning = { code: 'CURRENCY_CONVERTED', message: warning ? `${warning.message}; ${message}` : message };
          }

          if (candidates.length === 0) {
            skip(territoryCode, `No Apple price points available for ${territoryCode} (${currency})`);
            continue;
          }
          if (warning) {
            warnings[territoryCode] = warning.message;
            warningCodes[territoryCode] = warning.code;
          }

          const closest = candidates.reduce((best, pp) => {
            const ppPrice = parseFloat(pp.customerPrice);
            const bestPrice = parseFloat(best.customerPrice);
            return Math.abs(ppPrice - target) < Math.abs(bestPrice - target)
              ? pp
              : best;
          });

          resolved[territoryCode] = {
            pricePointId: closest.id,
            tierPrice: parseFloat(closest.customerPrice),
            customerPrice: closest.customerPrice,
            currency: liveCurrency,
          };
        }

        writer.done({ resolved, skipped, skippedReasons, skippedCodes, warnings, warningCodes });
      } catch (error) {
        console.error('Error resolving subscription price points:', error);

        if (error instanceof RateLimitError) {
          writer.error(
            `Failed to resolve price points: ${error.successCount} of ${error.totalCount} territories succeeded before failure`,
            error.successCount,
            error.totalCount
          );
        } else {
          writer.error(getAppleErrorMessage(error, 'Failed to resolve price points'));
        }
      }
    })();

    return new Response(stream, { headers: NDJSON_HEADERS });
  } catch (error) {
    console.error('Error in batch price points:', error);

    return appleErrorResponse(error, 'Failed to resolve price points');
  }
}
