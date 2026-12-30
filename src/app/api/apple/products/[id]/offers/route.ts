import { NextRequest, NextResponse } from 'next/server';
import { requireAppleAuth } from '@/middleware/auth';
import { appleErrorResponse } from '../../../_lib/error-response';
import { AppleAdapter } from '@/lib/adapters/apple';
import { validateAndDecodeAppleProductId, ValidationError } from '@/lib/validation';
import { RequestBudget } from '@/lib/utils/request-budget';

// GET /api/apple/products/[id]/offers ([id] = the product ID / SKU)
// Read-only: the offer codes of one of the selected app's in-app purchases
// (found by product ID in the app's own list, so another app's product is
// never read), each with its prices per territory and whether it is active.
// Code values and code batches are never read.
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
    const adapter = new AppleAdapter({ ...auth.connection, budget: new RequestBudget() });
    const product = await adapter.findInAppPurchase(productId);
    return NextResponse.json({ product, offers: await adapter.fetchOffers(product) });
  } catch (error) {
    console.error('Error reading in-app purchase offer codes:', error);
    return appleErrorResponse(error, 'Failed to read offer codes');
  }
}
