import { NextResponse } from 'next/server';
import { getExchangeRates, getCacheStatus, NoApiKeyError } from '@/lib/exchange-rates/client';

// Public (index checker). Rates come from the daily snapshot (Workers) or the
// operator's key and its caches; nothing in the request changes that, and
// there is no refresh: ?refresh=true is ignored.
export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const statusOnly = searchParams.get('status') === 'true';

  try {
    // Just return status if requested
    if (statusOnly) {
      const status = await getCacheStatus();
      return NextResponse.json({
        success: true,
        status,
      });
    }

    const data = await getExchangeRates();

    return NextResponse.json({
      success: true,
      data: {
        base: data.base,
        rates: data.rates,
        timestamp: data.timestamp,
        fetchedAt: data.fetchedAt,
      },
      metadata: {
        currencyCount: Object.keys(data.rates).length,
        cacheAge: Date.now() - new Date(data.fetchedAt).getTime(),
      },
    });
  } catch (error) {
    if (error instanceof NoApiKeyError) {
      return NextResponse.json({
        success: false,
        noApiKey: true,
        error: error.message,
      });
    }

    console.error('Exchange rates API error:', error);

    return NextResponse.json(
      {
        success: false,
        error: 'Failed to fetch exchange rates',
      },
      { status: 500 }
    );
  }
}
