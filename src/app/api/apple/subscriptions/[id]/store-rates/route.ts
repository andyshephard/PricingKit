import { NextRequest, NextResponse } from 'next/server';
import { requireAppleAuth } from '@/middleware/auth';
import { appleErrorResponse } from '../../../_lib/error-response';
import { assertSubscriptionInApp } from '@/lib/apple-connect/ownership';
import { subscriptionStoreRates } from '@/lib/apple-connect/store-rates';
import { appleInternalIdSchema } from '@/lib/validation';
import { RequestBudget } from '@/lib/utils/request-budget';

// GET /api/apple/subscriptions/[id]/store-rates
// Read-only: the App Store's own conversion out of US dollars per territory
// (alpha-2), from Apple's equalizations of this subscription's USA price point
// nearest USD 100 (proceeds over the US proceeds). The bulk pricing dialog uses
// it for a currency the live exchange rates lack, before the built-in fallback
// rates, and says so on the row (board decision PRI-197: never skip a region).
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const auth = requireAppleAuth(request);
    if (!auth.ok) return auth.response;
    const { id } = await params;
    if (!appleInternalIdSchema.safeParse(id).success) {
      return NextResponse.json({ error: 'Use the numeric App Store Connect subscription ID' }, { status: 400 });
    }
    const ctx = { budget: new RequestBudget() };
    // API keys reach every app of a team: refuse another app's subscription
    await assertSubscriptionInApp(auth.connection, id, ctx);
    return NextResponse.json(await subscriptionStoreRates(auth.connection, id, ctx));
  } catch (error) {
    console.error('Error reading App Store price equalizations:', error);
    return appleErrorResponse(error, 'Failed to read App Store price equalizations');
  }
}
