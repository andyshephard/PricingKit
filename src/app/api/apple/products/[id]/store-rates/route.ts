import { NextRequest, NextResponse } from 'next/server';
import { requireAppleAuth } from '@/middleware/auth';
import { appleErrorResponse } from '../../../_lib/error-response';
import { getInAppPurchase } from '@/lib/apple-connect/products';
import { inAppPurchaseStoreRates } from '@/lib/apple-connect/store-rates';
import { inAppPurchaseStorePrices } from '@/lib/apple-connect/store-prices';
import { validateAndDecodeAppleProductId, ValidationError } from '@/lib/validation';
import { RequestBudget } from '@/lib/utils/request-budget';
import { alpha2ToAlpha3 } from '@/lib/apple-connect/territories';

// GET /api/apple/products/[id]/store-rates ([id] = the product ID / SKU)
// Read-only: the App Store's own conversion out of US dollars per territory
// (alpha-2), from Apple's equalizations of this in-app purchase's USA price
// point nearest USD 100 (proceeds over the US proceeds). The bulk pricing
// dialog uses it for a currency the live exchange rates lack, before the
// built-in fallback rates (PRI-213, as PRI-197 for subscriptions). The product
// is found by SKU in the selected app's own list, so another app's in-app
// purchase (API keys are team-wide) is never read.
//
// ?anchor=base[&territory=<alpha-2>] (PRI-267, "Store price" column):
// instead, Apple's equalizations of the price point the base territory is on
// now (`{ storePrices }`, or `{ storePrices: null, reason }`). The territory
// is the one the bulk dialog keys its cache by (PRI-283); without it, the
// price schedule's base territory (one more read).
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const auth = requireAppleAuth(request);
    if (!auth.ok) return auth.response;
    const { id } = await params;
    let productId: string;
    try {
      productId = validateAndDecodeAppleProductId(id);
    } catch (error) {
      if (error instanceof ValidationError) return NextResponse.json({ error: error.message, details: error.details }, { status: 400 });
      throw error;
    }
    const anchor = request.nextUrl.searchParams.get('anchor');
    if (anchor !== null && anchor !== 'base') {
      return NextResponse.json({ error: 'anchor must be "base"' }, { status: 400 });
    }
    const territory = request.nextUrl.searchParams.get('territory');
    if (territory !== null && (anchor !== 'base' || !/^[A-Z]{2}$/.test(territory) || !alpha2ToAlpha3(territory))) {
      return NextResponse.json({ error: 'territory (alpha-2) goes with ?anchor=base' }, { status: 400 });
    }
    const ctx = { budget: new RequestBudget() };
    const product = await getInAppPurchase(auth.connection, productId, ctx);
    if (!product) return NextResponse.json({ error: 'Product not found' }, { status: 404 });
    if (anchor === 'base') {
      return NextResponse.json(await inAppPurchaseStorePrices(auth.connection, product.id, ctx, territory ? { territory } : {}));
    }
    return NextResponse.json(await inAppPurchaseStoreRates(auth.connection, product.id, ctx));
  } catch (error) {
    console.error('Error reading App Store price equalizations:', error);
    return appleErrorResponse(error, 'Failed to read App Store price equalizations');
  }
}
