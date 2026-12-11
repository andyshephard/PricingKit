import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireGoogleAuth } from '@/middleware/auth';
import {
  getSubscription,
  updateBasePlanPrices,
  deleteBasePlanRegionPrice,
} from '@/lib/google-play/subscriptions';
import { GOOGLE_PRICING_WRITE_DENIED_ERROR } from '@/lib/google-play/errors';
import { toApiError } from '@/lib/utils/api-error';
import {
  validateAndDecodeSku,
  ValidationError,
  moneySchema,
  regionCodeSchema,
  googlePlayBasePlanIdSchema,
} from '@/lib/validation';
import { rejectCrossSite, readJsonBody, LARGE_BODY_LIMIT } from '@/lib/request-guard';

const regionalConfigSchema = z.object({
  regionCode: regionCodeSchema,
  price: moneySchema,
  newSubscriberAvailability: z.boolean().optional(),
});

const updateBasePlanSchema = z.object({
  basePlanId: googlePlayBasePlanIdSchema,
  regionalConfigs: z.array(regionalConfigSchema),
});

const deleteRegionSchema = z.object({
  basePlanId: googlePlayBasePlanIdSchema,
  regionCode: regionCodeSchema,
});

type RouteParams = { params: Promise<{ id: string }> };

/**
 * Maps a base plan write's failure by its HTTP status (`toApiError`), not a
 * numeric `code`: the store helpers throw ApiErrors whose `code` is a string
 * (NOT_FOUND, NO_REGIONS_VERSION). Google's refusals (400/409/412) and our
 * own (422 NO_REGIONS_VERSION) keep their message; anything else is generic.
 */
function writeErrorResponse(
  error: unknown,
  messages: { notFound: string; failed: string; authExpired?: boolean }
): NextResponse {
  const apiError = toApiError(error, 'google');
  const status = apiError.status;

  if (status === 401 && messages.authExpired) {
    return NextResponse.json({ error: 'Authentication expired. Please reconnect.' }, { status: 401 });
  }
  if (status === 403) {
    return NextResponse.json(GOOGLE_PRICING_WRITE_DENIED_ERROR, { status: 403 });
  }
  if (status === 404) {
    return NextResponse.json({ error: messages.notFound }, { status: 404 });
  }
  if (status === 400 || status === 409 || status === 412 || status === 422) {
    const code = typeof apiError.code === 'string' ? { code: apiError.code } : {};
    return NextResponse.json({ error: apiError.message || messages.failed, ...code }, { status });
  }

  // Unexpected failures: the details are logged by the caller, not sent to the client
  return NextResponse.json({ error: messages.failed }, { status: 500 });
}

export async function GET(
  request: NextRequest,
  context: RouteParams
) {
  try {
    const auth = requireGoogleAuth(request);
    if (!auth.ok) return auth.response;
    const { tokens } = auth;

    const params = await context.params;

    // Validate and decode product ID
    let productId: string;
    try {
      productId = validateAndDecodeSku(params.id);
    } catch (error) {
      if (error instanceof ValidationError) {
        return NextResponse.json(
          { error: error.message, details: error.details },
          { status: 400 }
        );
      }
      throw error;
    }

    const subscription = await getSubscription(tokens, auth.packageName, productId);

    if (!subscription) {
      return NextResponse.json(
        { error: 'Subscription not found' },
        { status: 404 }
      );
    }

    return NextResponse.json({ subscription });
  } catch (error: unknown) {
    console.error('Subscription get error:', error);
    const err = error as { code?: number };

    if (err.code === 404) {
      return NextResponse.json(
        { error: 'Subscription not found' },
        { status: 404 }
      );
    }

    return NextResponse.json(
      { error: 'Failed to fetch subscription' },
      { status: 500 }
    );
  }
}

export async function PATCH(
  request: NextRequest,
  context: RouteParams
) {
  const crossSite = rejectCrossSite(request);
  if (crossSite) return crossSite;
  try {
    const auth = requireGoogleAuth(request);
    if (!auth.ok) return auth.response;
    const { tokens } = auth;

    const params = await context.params;

    // Validate and decode product ID
    let productId: string;
    try {
      productId = validateAndDecodeSku(params.id);
    } catch (error) {
      if (error instanceof ValidationError) {
        return NextResponse.json(
          { error: error.message, details: error.details },
          { status: 400 }
        );
      }
      throw error;
    }

    const read = await readJsonBody(request, LARGE_BODY_LIMIT);
    if (!read.ok) return read.response;
    const body = read.body;

    const result = updateBasePlanSchema.safeParse(body);
    if (!result.success) {
      return NextResponse.json(
        { error: 'Invalid request body', details: result.error.issues },
        { status: 400 }
      );
    }

    const updatedBasePlan = await updateBasePlanPrices(
      tokens,
      auth.packageName,
      productId,
      result.data.basePlanId,
      result.data.regionalConfigs
    );

    return NextResponse.json({ basePlan: updatedBasePlan });
  } catch (error: unknown) {
    console.error('Subscription update error:', error);
    return writeErrorResponse(error, {
      notFound: 'Subscription or base plan not found',
      failed: 'Failed to update subscription',
    });
  }
}

export async function DELETE(
  request: NextRequest,
  context: RouteParams
) {
  const crossSite = rejectCrossSite(request);
  if (crossSite) return crossSite;
  try {
    const auth = requireGoogleAuth(request);
    if (!auth.ok) return auth.response;
    const { tokens } = auth;

    const params = await context.params;

    // Validate and decode product ID
    let productId: string;
    try {
      productId = validateAndDecodeSku(params.id);
    } catch (error) {
      if (error instanceof ValidationError) {
        return NextResponse.json(
          { error: error.message, details: error.details },
          { status: 400 }
        );
      }
      throw error;
    }

    const read = await readJsonBody(request, LARGE_BODY_LIMIT);
    if (!read.ok) return read.response;
    const body = read.body;

    const result = deleteRegionSchema.safeParse(body);
    if (!result.success) {
      return NextResponse.json(
        { error: 'Invalid request body', details: result.error.issues },
        { status: 400 }
      );
    }

    const updatedBasePlan = await deleteBasePlanRegionPrice(
      tokens,
      auth.packageName,
      productId,
      result.data.basePlanId,
      result.data.regionCode
    );

    return NextResponse.json({ basePlan: updatedBasePlan });
  } catch (error: unknown) {
    console.error('Region price delete error:', error);
    return writeErrorResponse(error, {
      notFound: 'Subscription, base plan or region not found',
      failed: 'Failed to delete region price',
      authExpired: true,
    });
  }
}
