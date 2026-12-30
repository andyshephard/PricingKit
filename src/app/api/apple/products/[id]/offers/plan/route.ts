import { NextRequest, NextResponse } from 'next/server';
import { requireAppleAuth } from '@/middleware/auth';
import { appleErrorResponse } from '../../../../_lib/error-response';
import { appleCreateSpec, appleInAppPlanBodySchema, issuesText } from '@/app/api/_lib/inapp-offers';
import { withLiveRates } from '@/app/api/_lib/offer-strategy-rates';
import { AppleAdapter } from '@/lib/adapters/apple';
import { validateAndDecodeAppleProductId, ValidationError } from '@/lib/validation';
import { RequestBudget } from '@/lib/utils/request-budget';
import { ChangeSetValidationError, InAppOfferLifecycleError, inAppOfferSpecProblems } from '@/lib/pricing';
import { rejectCrossSite, readJsonBody, LARGE_BODY_LIMIT } from '@/lib/request-guard';

// POST /api/apple/products/[id]/offers/plan ([id] = the product ID / SKU)
// Dry run for the web app's offer codes on one of the selected app's in-app
// purchases: `create` (prices from a percent of each territory's price or
// fixed prices, snapped to the product's own price points; eligibility
// required) or `activate` / `deactivate` of an existing code. Reads only;
// returns the plan, its hash and the preview entry.
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const crossSite = rejectCrossSite(request);
  if (crossSite) return crossSite;
  try {
    const auth = requireAppleAuth(request);
    if (!auth.ok) return auth.response;
    const { connection } = auth;
    const { id } = await params;
    let productId: string;
    try {
      productId = validateAndDecodeAppleProductId(id);
    } catch (error) {
      if (error instanceof ValidationError) return NextResponse.json({ error: error.message, details: error.details }, { status: 400 });
      throw error;
    }
    const read = await readJsonBody(request, LARGE_BODY_LIMIT);
    if (!read.ok) return read.response;
    const parsed = appleInAppPlanBodySchema.safeParse(read.body);
    if (!parsed.success) return NextResponse.json({ error: issuesText(parsed.error.issues) }, { status: 400 });
    const body = parsed.data;
    const app = { bundleId: connection.bundleId };
    const adapter = new AppleAdapter({ ...connection, budget: new RequestBudget() });
    let plan;
    if (body.action === 'create') {
      // A strategy rule is priced at the operator's exchange rates, as the bulk modals are (fallback table without them)
      const [pricing] = await withLiveRates([body.pricing]);
      const spec = { ...appleCreateSpec(productId, body), pricing };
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
    console.error('Error planning in-app purchase offer code:', error);
    return appleErrorResponse(error, 'Failed to plan the offer code');
  }
}
