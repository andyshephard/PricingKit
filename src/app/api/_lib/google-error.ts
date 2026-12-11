import type { NextResponse } from 'next/server';
import { storeRefusedTokenResponse } from '@/middleware/auth';
import { getErrorStatus } from '@/lib/utils/api-error';

export const GOOGLE_REFUSED_TOKEN_MESSAGE = 'Google Play refused the access token. Connect again if this keeps happening.';

/**
 * Google refused the token (401): answer STORE_REFUSED_TOKEN with a Date
 * header, like the Apple routes, so the browser retries a read once and then
 * asks to connect again. Google's own message isn't forwarded. Null for any
 * other error.
 */
export function googleRefusedTokenResponse(error: unknown): NextResponse | null {
  return getErrorStatus(error) === 401 ? storeRefusedTokenResponse(GOOGLE_REFUSED_TOKEN_MESSAGE) : null;
}
