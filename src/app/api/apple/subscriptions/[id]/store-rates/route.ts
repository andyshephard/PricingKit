import { NextRequest, NextResponse } from 'next/server';
import { requireAppleAuth } from '@/middleware/auth';
import { appleErrorResponse } from '../../../_lib/error-response';
import { assertSubscriptionInApp } from '@/lib/apple-connect/ownership';
import { subscriptionStoreRates } from '@/lib/apple-connect/store-rates';
import { subscriptionStorePrices } from '@/lib/apple-connect/store-prices';
import { alpha2ToAlpha3 } from '@/lib/apple-connect/territories';
import { appleInternalIdSchema } from '@/lib/validation';
import { RequestBudget } from '@/lib/utils/request-budget';

// GET /api/apple/subscriptions/[id]/store-rates
// Read-only: the App Store's own conversion out of US dollars per territory
// (alpha-2), from Apple's equalizations of this subscription's USA price point
// nearest USD 100 (proceeds over the US proceeds). The bulk pricing dialog uses
// it for a currency the live exchange rates lack, before the built-in fallback
// rates, and says so on the row (board decision PRI-197: never skip a region).
//
// ?anchor=base&territory=<alpha-2> (PRI-267, "Store price" column): instead,
// Apple's equalizations of the price point the base territory is on now
// (`{ storePrices }`, or `{ storePrices: null, reason }`). The territory is
// the caller's per-product base territory: there is no default.
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const auth = requireAppleAuth(request);
    if (!auth.ok) return auth.response;
    const { id } = await params;
    if (!appleInternalIdSchema.safeParse(id).success) {
      return NextResponse.json({ error: 'Use the numeric App Store Connect subscription ID' }, { status: 400 });
    }
    const query = request.nextUrl.searchParams;
    const anchor = query.get('anchor');
    const territory = query.get('territory');
    if (anchor !== null && anchor !== 'base') {
      return NextResponse.json({ error: 'anchor must be "base"' }, { status: 400 });
    }
    if (anchor === 'base' && (!territory || !/^[A-Z]{2}$/.test(territory) || !alpha2ToAlpha3(territory))) {
      return NextResponse.json({ error: 'Name the base territory (alpha-2) with ?territory=' }, { status: 400 });
    }
    const ctx = { budget: new RequestBudget() };
    // API keys reach every app of a team: refuse another app's subscription
    await assertSubscriptionInApp(auth.connection, id, ctx);
    if (anchor === 'base') return NextResponse.json(await subscriptionStorePrices(auth.connection, id, territory!, ctx));
    return NextResponse.json(await subscriptionStoreRates(auth.connection, id, ctx));
  } catch (error) {
    console.error('Error reading App Store price equalizations:', error);
    return appleErrorResponse(error, 'Failed to read App Store price equalizations');
  }
}
