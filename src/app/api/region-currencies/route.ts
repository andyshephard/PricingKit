import { NextRequest, NextResponse } from 'next/server';
import { requireGoogleAuth, storeRefusedTokenResponse } from '@/middleware/auth';
import { fetchLiveRegions } from '@/lib/google-play/region-currencies';
import { getErrorStatus } from '@/lib/utils/api-error';
import { RequestBudget } from '@/lib/utils/request-budget';

// GET /api/region-currencies
// Read-only: the currency Google Play bills each region in now, and Play's
// current regions version, from one price conversion (a read-only POST) for
// the selected app (X-PK-App). The product and subscription pages compare it
// with each stored region price to flag a region Play moved to a new billing
// currency (e.g. AR: ARS -> USD). Nothing is hard-coded or stored.
export async function GET(request: NextRequest) {
  try {
    const auth = requireGoogleAuth(request);
    if (!auth.ok) return auth.response;
    const live = await fetchLiveRegions(auth.tokens, auth.packageName, { budget: new RequestBudget() });
    return NextResponse.json({ ...(live.version ? { regionsVersion: live.version } : {}), currencies: live.currencies });
  } catch (error) {
    console.error('Error reading Google Play region currencies:', error);
    const status = getErrorStatus(error);
    if (status === 401) return storeRefusedTokenResponse('Google Play refused the access token');
    if (status === 403 || status === 404 || status === 429) {
      return NextResponse.json({ error: 'Google Play refused the region currency read' }, { status });
    }
    return NextResponse.json({ error: 'Failed to read region currencies' }, { status: 500 });
  }
}
