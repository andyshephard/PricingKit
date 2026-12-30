import { NextRequest, NextResponse } from 'next/server';
import { requireGoogleAuth } from '@/middleware/auth';
import { googleRefusedTokenResponse } from '@/app/api/_lib/google-error';
import { PlayAdapter } from '@/lib/adapters/play';
import { getErrorStatus, toApiError } from '@/lib/utils/api-error';
import { RequestBudget } from '@/lib/utils/request-budget';
import { validateAndDecodeSku, ValidationError } from '@/lib/validation';

// GET /api/products/[sku]/offers
// Read-only: the offers of a Google Play one-time product's first purchase
// option (the one PricingKit prices), each read strictly: state, tags, times
// and each region's discount; anything PricingKit can't read exactly is in
// `problems` / `territoryProblems`. The app is the selected app (X-PK-App);
// every request gets its own request budget.
export async function GET(request: NextRequest, { params }: { params: Promise<{ sku: string }> }) {
  try {
    const auth = requireGoogleAuth(request);
    if (!auth.ok) return auth.response;
    const { sku } = await params;
    let productId: string;
    try {
      productId = validateAndDecodeSku(sku);
    } catch (error) {
      if (error instanceof ValidationError) return NextResponse.json({ error: error.message, details: error.details }, { status: 400 });
      throw error;
    }
    const adapter = new PlayAdapter({ tokens: auth.tokens, packageName: auth.packageName, budget: new RequestBudget() });
    const purchaseOptionId = await adapter.oneTimePurchaseOption({ platform: 'google', type: 'inapp', productId });
    const offers = await adapter.fetchOffers({ platform: 'google', type: 'inapp', productId, purchaseOptionId });
    return NextResponse.json({ purchaseOptionId, offers });
  } catch (error) {
    console.error('Error fetching Play one-time product offers:', error);
    const refused = googleRefusedTokenResponse(error);
    if (refused) return refused;
    const status = getErrorStatus(error);
    if (status === 403 || status === 404 || status === 409 || status === 422 || status === 429) {
      return NextResponse.json({ error: toApiError(error, 'google').message }, { status });
    }
    return NextResponse.json({ error: 'Failed to fetch offers' }, { status: 500 });
  }
}
