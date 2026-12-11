import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireAppleAuth } from '@/middleware/auth';
import {
  getInAppPurchase,
  getBaseTerritoryForProduct,
  listInAppPurchasePriceEntries,
  inAppPurchasePriceView,
  type NormalizedAppleProduct,
  replaceInAppPurchaseManualPrices,
  toAppleTerritoryId,
  resolvePPPPricesToPricePoints,
  type PPPResolutionResult,
} from '@/lib/apple-connect';
import { appleErrorResponse, getAppleErrorMessage } from '../../_lib/error-response';
import {
  validateAndDecodeAppleProductId,
  ValidationError,
  regionCodeSchema,
  currencyCodeSchema,
} from '@/lib/validation';
import { RequestBudget } from '@/lib/utils/request-budget';
import { rejectCrossSite, readJsonBody, LARGE_BODY_LIMIT } from '@/lib/request-guard';
import type { RequestContext } from '@/lib/utils/request-budget';

// Prices and base territory through the strict reader (every page, territory,
// price point and currency from relationships only): current and scheduled
// prices apart, unreadable ones listed in priceProblems rather than guessed
async function readPricesInto(
  connection: Parameters<typeof getInAppPurchase>[0],
  product: NormalizedAppleProduct,
  ctx: RequestContext = {}
): Promise<void> {
  const [{ entries, warnings }, baseTerritory] = await Promise.all([
    listInAppPurchasePriceEntries(connection, product.id, ctx),
    getBaseTerritoryForProduct(connection, product.id, ctx),
  ]);
  const view = inAppPurchasePriceView(entries, warnings, new Date().toISOString().slice(0, 10));
  if (view.priceProblems.length > 0) console.error('Apple in-app purchase: unreadable prices:', view.priceProblems);
  product.prices = view.prices;
  product.scheduledPrices = view.scheduledPrices;
  if (view.priceProblems.length > 0) product.priceProblems = view.priceProblems;
  product.baseTerritory = baseTerritory ?? undefined;
}

// GET /api/apple/products/[id] - Get a single product with prices
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const auth = requireAppleAuth(request);
    if (!auth.ok) return auth.response;
    const { connection } = auth;

    const { id } = await params;

    // Validate and decode product ID
    let productId: string;
    try {
      productId = validateAndDecodeAppleProductId(id);
    } catch (error) {
      if (error instanceof ValidationError) {
        return NextResponse.json(
          { error: error.message, details: error.details },
          { status: 400 }
        );
      }
      throw error;
    }

    const product = await getInAppPurchase(connection, productId);
    if (!product) {
      return NextResponse.json(
        { error: 'Product not found' },
        { status: 404 }
      );
    }

    await readPricesInto(connection, product);

    return NextResponse.json({ product });
  } catch (error) {
    console.error('Error fetching Apple product:', error);

    return appleErrorResponse(error, 'Failed to fetch product');
  }
}

// Schema for price update - supports both pricePointId and Money format
const updatePriceSchema = z.object({
  prices: z.record(
    regionCodeSchema,
    z.union([
      // Format 1: Direct price point ID
      z.object({
        pricePointId: z.string().min(1),
        startDate: z.string().optional(),
      }),
      // Format 2: Money format (from bulk pricing modal)
      z.object({
        currencyCode: currencyCodeSchema,
        units: z.string().regex(/^-?\d+$/, 'Units must be a numeric string'),
        nanos: z.number().int().min(-999999999).max(999999999).optional(),
      }),
    ])
  ),
  defaultPrice: z.object({
    currencyCode: currencyCodeSchema,
    units: z.string().regex(/^-?\d+$/, 'Units must be a numeric string'),
    nanos: z.number().int().min(-999999999).max(999999999).optional(),
  }).optional(),
});

// PATCH /api/apple/products/[id] - Update product prices
export async function PATCH(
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
    // One budget for the whole run (Apple allows ~3600 requests/hour per key)
    const ctx = { budget: new RequestBudget() };

    // Validate and decode product ID
    let productId: string;
    try {
      productId = validateAndDecodeAppleProductId(id);
    } catch (error) {
      if (error instanceof ValidationError) {
        return NextResponse.json(
          { error: error.message, details: error.details },
          { status: 400 }
        );
      }
      throw error;
    }

    const read = await readJsonBody(request, LARGE_BODY_LIMIT);
    if (!read.ok) return read.response;
    const body = read.body;
    const result = updatePriceSchema.safeParse(body);

    if (!result.success) {
      return NextResponse.json(
        { error: 'Invalid request body', details: result.error.issues },
        { status: 400 }
      );
    }

    // Get the product to find its internal ID. Looked up by SKU in the selected app's own
    // in-app purchase list, so another app's product (API keys are team-wide) is never found
    const product = await getInAppPurchase(connection, productId, ctx);
    if (!product) {
      return NextResponse.json(
        { error: 'Product not found' },
        { status: 404 }
      );
    }

    // Fetch base territory from Apple's dedicated endpoint
    product.baseTerritory =
      (await getBaseTerritoryForProduct(connection, product.id, ctx)) ?? undefined;

    // Update prices
    const { prices } = result.data;

    // Check if any price uses Money format (vs pricePointId format)
    const usesMoneyFormat = Object.values(prices).some(p => 'currencyCode' in p);

    // Track skipped territories for response
    let skippedTerritories: string[] = [];
    // Scheduled prices of changed territories that stay in place (they still take effect)
    let keptScheduled: Array<{ territoryId: string; startDate: string }> = [];
    let updatedCount = 0;

    if (usesMoneyFormat) {
      // Money format - process ALL territories with PPP pricing
      // Filter to only Money format prices
      const moneyPrices: Record<string, { currencyCode: string; units: string; nanos?: number }> = {};
      for (const [territoryCode, price] of Object.entries(prices)) {
        if ('currencyCode' in price) {
          moneyPrices[territoryCode] = price;
        }
      }

      if (Object.keys(moneyPrices).length === 0) {
        return NextResponse.json(
          { error: 'No valid prices provided' },
          { status: 400 }
        );
      }

      // Ensure base territory is included. Only a product with no price
      // schedule yet has no base territory (read errors are thrown above);
      // a new schedule uses USA as its base
      const baseTerritory = product.baseTerritory || 'USA';
      if (!moneyPrices[baseTerritory]) {
        return NextResponse.json(
          { error: `${baseTerritory} price required when using calculated prices. Apple uses ${baseTerritory} as the base territory.` },
          { status: 400 }
        );
      }

      // Resolve all PPP prices to price points (batched parallel requests)
      const result: PPPResolutionResult = await resolvePPPPricesToPricePoints(
        connection,
        product.id,
        moneyPrices,
        ctx
      );

      skippedTerritories = result.skipped;

      if (result.resolved.length === 0) {
        return NextResponse.json(
          {
            error: 'Could not resolve any price points',
            skipped: result.skipped
          },
          { status: 400 }
        );
      }


      // The base territory's own price must be among the resolved ones;
      // otherwise the schedule would silently keep its old base price
      const resolvedBase = result.resolved.some(
        (r) => r.territoryId === baseTerritory || toAppleTerritoryId(r.territoryId) === toAppleTerritoryId(baseTerritory)
      );
      if (!resolvedBase) {
        return NextResponse.json(
          { error: `Could not resolve a price point for the base territory ${baseTerritory}; nothing was changed.`, skipped: result.skipped },
          { status: 422 }
        );
      }

      // One schedule: the resolved territories change, every other
      // territory keeps its manual prices (and scheduled prices stay)
      const changes: Record<string, { pricePointId: string }> = {};
      for (const { territoryId, pricePointId } of result.resolved) changes[territoryId] = { pricePointId };
      const merged = await replaceInAppPurchaseManualPrices(connection, product.id, changes, baseTerritory, ctx);
      keptScheduled = merged.keptScheduled;

      updatedCount = result.resolved.length;
    } else {
      // Direct pricePointId format. Apple's schedule POST replaces the whole
      // schedule, so every territory goes into ONE schedule together with the
      // manual prices of territories not being changed.
      const changes: Record<string, { pricePointId: string; startDate?: string }> = {};
      for (const [territoryCode, priceData] of Object.entries(prices)) {
        if ('pricePointId' in priceData) changes[territoryCode] = priceData;
      }
      let baseTerritory = product.baseTerritory;
      if (!baseTerritory) {
        // No schedule yet: a single immediate price defines the base territory
        const entries = Object.entries(changes);
        if (entries.length !== 1 || entries[0][1].startDate) {
          return NextResponse.json(
            { error: 'This product has no price schedule yet. Set one immediate price first; its territory becomes the base territory.' },
            { status: 422 }
          );
        }
        baseTerritory = toAppleTerritoryId(entries[0][0]);
      }
      const result = await replaceInAppPurchaseManualPrices(connection, product.id, changes, baseTerritory, ctx);
      updatedCount = result.sent;
      keptScheduled = result.keptScheduled;
    }

    // Fetch updated product. The write is already done, so a failed refresh
    // is reported alongside the result rather than as a failure
    let updatedProduct: Awaited<ReturnType<typeof getInAppPurchase>> = null;
    let refreshError: string | undefined;
    try {
      updatedProduct = await getInAppPurchase(connection, productId, ctx);
      if (updatedProduct) await readPricesInto(connection, updatedProduct, ctx);
    } catch (error) {
      console.error('Error refreshing Apple product after update:', error);
      updatedProduct = null;
      refreshError = getAppleErrorMessage(error, 'Could not reload prices after the update');
    }

    return NextResponse.json({
      success: true,
      product: updatedProduct,
      updated: updatedCount,
      ...(keptScheduled.length > 0 ? { keptScheduled } : {}),
      skipped: skippedTerritories,
      ...(refreshError ? { refreshError } : {}),
    });
  } catch (error) {
    console.error('Error updating Apple product:', error);

    return appleErrorResponse(error, 'Failed to update prices');
  }
}
