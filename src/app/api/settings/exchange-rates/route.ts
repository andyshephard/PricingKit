import { NextResponse } from 'next/server';

// GET: whether this server has its own Open Exchange Rates key. Never returns
// any part of it. It is the only key: users don't bring their own.
export async function GET() {
  if (process.env.OPEN_EXCHANGE_RATES_APP_ID) {
    return NextResponse.json({ success: true, hasKey: true, configured: true, source: 'environment' });
  }
  return NextResponse.json({ success: true, hasKey: false, source: 'none' });
}
