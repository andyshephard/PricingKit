import { NextRequest, NextResponse } from 'next/server';
import { requireGoogleAuth, storeRefusedTokenResponse } from '@/middleware/auth';
import { fetchLiveRegions } from '@/lib/google-play/region-currencies';
import { playStorePrices } from '@/lib/google-play/store-prices';
import { getErrorStatus } from '@/lib/utils/api-error';
import { RequestBudget } from '@/lib/utils/request-budget';

// GET /api/region-currencies
// Read-only: the currency Google Play bills each region in now, and Play's
// current regions version, from one price conversion (a read-only POST) for
// the selected app (X-PK-App). The product and subscription pages compare it
// with each stored region price to flag a region Play moved to a new billing
// currency (e.g. AR: ARS -> USD). Nothing is hard-coded or stored.
// `usdRates`: Play's own conversion of USD 100 per region, tax taken out, as
// units per USD: the bulk strategies' rate for a currency the live exchange
// rates lack, before the built-in fallback rates (PRI-197). `taxFactors`: each
// region's price over its price before tax from the same conversion, for the
// bulk modals' opt-in "include local tax" (PRI-265).
//
// ?price=<CUR> <decimal>&region=<XX> (PRI-267, "Store price" column): instead,
// Play's own conversion of that region's current price into every region
// (`{ storePrices }`, or `{ storePrices: null, reason }`), at most two
// conversions (see playStorePrices). Both parameters or neither.
const PRICE_PARAM = /^([A-Z]{3}) (\d{1,12}(?:\.\d{1,9})?)$/;

export async function GET(request: NextRequest) {
  try {
    const auth = requireGoogleAuth(request);
    if (!auth.ok) return auth.response;
    const query = request.nextUrl.searchParams;
    const price = query.get('price');
    const region = query.get('region');
    if (price !== null || region !== null) {
      const match = price !== null ? PRICE_PARAM.exec(price) : null;
      if (!match || region === null || !/^[A-Z]{2}$/.test(region)) {
        return NextResponse.json({ error: 'Give the base region (?region=GB) and its price (?price=GBP 4.99) together' }, { status: 400 });
      }
      return NextResponse.json(
        await playStorePrices(auth.tokens, auth.packageName, { region, currency: match[1], amount: match[2] }, { budget: new RequestBudget() })
      );
    }
    const live = await fetchLiveRegions(auth.tokens, auth.packageName, { budget: new RequestBudget() });
    return NextResponse.json({
      ...(live.version ? { regionsVersion: live.version } : {}),
      currencies: live.currencies,
      ...(live.usdRates ? { usdRates: live.usdRates } : {}),
      ...(live.taxFactors ? { taxFactors: live.taxFactors } : {}),
    });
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
