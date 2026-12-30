import { NextRequest, NextResponse } from 'next/server';
import { requireGoogleAuth } from '@/middleware/auth';
import { googleRefusedTokenResponse } from '@/app/api/_lib/google-error';
import { googleWriteRefusalResponse } from '@/app/api/_lib/google-write-refusal';
import { issuesText, playCreateSpec, playInAppPlanBodySchema } from '@/app/api/_lib/inapp-offers';
import { withLiveRates } from '@/app/api/_lib/offer-strategy-rates';
import { PlayAdapter } from '@/lib/adapters/play';
import { getErrorStatus, toApiError } from '@/lib/utils/api-error';
import { RequestBudget } from '@/lib/utils/request-budget';
import { validateAndDecodeSku, ValidationError } from '@/lib/validation';
import { ChangeSetValidationError, InAppOfferLifecycleError, inAppOfferSpecProblems } from '@/lib/pricing';
import { rejectCrossSite, readJsonBody, LARGE_BODY_LIMIT } from '@/lib/request-guard';

// POST /api/products/[sku]/offers/plan
// Dry run for the web app's offers on a Google Play one-time product of the
// selected app (X-PK-App): `create` (an offer from a rule: percent of the
// current price, fixed prices, or Play's own relative / absolute discount;
// percent and fixed become an exact amount off per region) or `activate` /
// `deactivate` of an existing offer. Reads the product, its offers and Play's
// regions version; returns the plan (pricingkit.changeset), its hash (what an
// apply must confirm) and the preview entry. Reads only; one budget per request.
export async function POST(request: NextRequest, { params }: { params: Promise<{ sku: string }> }) {
  const crossSite = rejectCrossSite(request);
  if (crossSite) return crossSite;
  try {
    const auth = requireGoogleAuth(request);
    if (!auth.ok) return auth.response;
    const { tokens, packageName } = auth;
    const { sku } = await params;
    let productId: string;
    try {
      productId = validateAndDecodeSku(sku);
    } catch (error) {
      if (error instanceof ValidationError) return NextResponse.json({ error: error.message, details: error.details }, { status: 400 });
      throw error;
    }
    const read = await readJsonBody(request, LARGE_BODY_LIMIT);
    if (!read.ok) return read.response;
    const parsed = playInAppPlanBodySchema.safeParse(read.body);
    if (!parsed.success) return NextResponse.json({ error: issuesText(parsed.error.issues) }, { status: 400 });
    const body = parsed.data;
    const app = { packageName };
    const adapter = new PlayAdapter({ tokens, packageName, budget: new RequestBudget() });
    let plan;
    if (body.action === 'create') {
      // A strategy rule is priced at the operator's exchange rates, as the bulk modals are (fallback table without them)
      const [pricing] = await withLiveRates([body.pricing]);
      const spec = { ...playCreateSpec(productId, body), pricing };
      const problems = inAppOfferSpecProblems(spec, app);
      if (problems.length) return NextResponse.json({ error: problems.join('; ') }, { status: 400 });
      plan = await adapter.planOffers({ app, offers: [], inAppOffers: [spec], createdAt: new Date().toISOString() });
    } else {
      plan = await adapter.planInAppOfferLifecycle({ app, productId, key: body.offer, action: body.action });
    }
    return NextResponse.json({ changeSet: plan.changeSet, hash: plan.hash, entry: plan.inAppEntries?.[0] ?? null });
  } catch (error) {
    if (error instanceof InAppOfferLifecycleError) return NextResponse.json({ error: error.message }, { status: 422 });
    if (error instanceof ChangeSetValidationError) return NextResponse.json({ error: error.issues.join('; ') }, { status: 422 });
    console.error('Error planning Play one-time product offer:', error);
    const refused = googleRefusedTokenResponse(error);
    if (refused) return refused;
    const own = googleWriteRefusalResponse(error);
    if (own) return own;
    const status = getErrorStatus(error);
    if (status === 403 || status === 404 || status === 409 || status === 422 || status === 429) {
      return NextResponse.json({ error: toApiError(error, 'google').message }, { status });
    }
    return NextResponse.json({ error: 'Failed to plan the offer' }, { status: 500 });
  }
}
