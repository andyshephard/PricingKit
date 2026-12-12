import { NextResponse } from 'next/server';
import { requireGoogleAuth } from '@/middleware/auth';
import { googleRefusedTokenResponse } from '@/app/api/_lib/google-error';
import { listInAppProducts } from '@/lib/google-play/products';

export async function GET(request: Request) {
  try {
    const auth = requireGoogleAuth(request);
    if (!auth.ok) return auth.response;
    const { tokens } = auth;

    const products = await listInAppProducts(tokens, auth.packageName);

    return NextResponse.json({ products });
  } catch (error: unknown) {
    console.error('Products list error:', error);
    const refused = googleRefusedTokenResponse(error);
    if (refused) return refused;
    const err = error as { code?: number; message?: string };

    if (err.code === 403) {
      return NextResponse.json(
        { error: 'Access denied. Check service account permissions.' },
        { status: 403 }
      );
    }
    if (err.code === 429) {
      return NextResponse.json(
        { error: 'Rate limited. Please try again later.' },
        { status: 429 }
      );
    }

    return NextResponse.json(
      { error: 'Failed to fetch products' },
      { status: 500 }
    );
  }
}
