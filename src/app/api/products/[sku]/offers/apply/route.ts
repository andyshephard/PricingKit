import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireGoogleAuth } from '@/middleware/auth';
import { googleRefusedTokenResponse } from '@/app/api/_lib/google-error';
import { googleWriteRefusalResponse } from '@/app/api/_lib/google-write-refusal';
import { inAppApplyRefusal, issuesText } from '@/app/api/_lib/inapp-offers';
import { PlayAdapter } from '@/lib/adapters/play';
import { getErrorStatus, toApiError } from '@/lib/utils/api-error';
import { RequestBudget } from '@/lib/utils/request-budget';
import { validateAndDecodeSku, ValidationError } from '@/lib/validation';
import { applyChangeSet, ChangeSetValidationError, ConfirmationRequiredError, confirmHashSchema, parseChangeSet, parseRun, RunValidationError, summarizeRun } from '@/lib/pricing';
import { rejectCrossSite, readJsonBody, LARGE_BODY_LIMIT } from '@/lib/request-guard';

const bodySchema = z
  .object({
    changeSet: z.unknown(),
    /** changeSetHash of the plan the user reviewed */
    confirm: confirmHashSchema,
    /** A previous run of this plan, to resume */
    run: z.unknown().optional(),
  })
  .strict();

// POST /api/products/[sku]/offers/apply
// Applies a one-time product offer plan made by .../offers/plan. Every op must
// be a Play one-time product offer create, edit, activation or deactivation
// on this product in the signed-in package (X-PK-App), never a delete (CLI
// only), and `confirm` must be the plan's hash. The executor checks each
// offer against Play before sending (changed since the plan: STATE_CHANGED,
// nothing sent); the response is the run log (pricingkit.applyRun).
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
    const parsed = bodySchema.safeParse(read.body);
    if (!parsed.success) return NextResponse.json({ error: issuesText(parsed.error.issues) }, { status: 400 });
    const changeSet = parseChangeSet(parsed.data.changeSet);
    const run = parsed.data.run === undefined ? undefined : parseRun(parsed.data.run);

    if (!('packageName' in changeSet.app) || changeSet.app.packageName !== packageName) {
      return NextResponse.json({ error: 'This plan is for a different app than the one you are signed in to' }, { status: 409 });
    }
    const refusal = inAppApplyRefusal(changeSet, 'play.oneTimeOffer', (p) => p.platform === 'google' && p.type === 'inapp' && p.productId === productId);
    if (refusal) return NextResponse.json({ error: refusal }, { status: 400 });

    const budget = new RequestBudget();
    const adapter = new PlayAdapter({ tokens, packageName, budget });
    // The plan's app must be the selected app, and the product must be in its package
    // (APP_MISMATCH / 404 otherwise; reading the purchase option proves it). The executor checks again.
    adapter.verifyApp(changeSet.app);
    const option = await adapter.oneTimePurchaseOption({ platform: 'google', type: 'inapp', productId });
    // Only the first purchase option is supported: every op must name it (the executor groups ops by product only)
    const otherOption = changeSet.ops.find((op) => !('purchaseOptionId' in op.target.product) || op.target.product.purchaseOptionId !== option);
    if (otherOption) return NextResponse.json({ error: `Every op must be on the product's first purchase option (${option})`, code: 'UNSUPPORTED_OPERATION' }, { status: 400 });
    const result = await applyChangeSet(changeSet, { adapter, budget, confirm: parsed.data.confirm, verify: true, ...(run ? { run } : {}) });
    const summary = summarizeRun(result);
    const refusedOp = result.ops.find((r) => r.error && getErrorStatus(r.error) === 401);
    if (refusedOp) {
      const refused = googleRefusedTokenResponse(refusedOp.error, { run: result, summary });
      if (refused) return refused;
    }
    return NextResponse.json({ run: result, summary });
  } catch (error) {
    if (error instanceof ConfirmationRequiredError) return NextResponse.json({ error: error.message }, { status: 409 });
    if (error instanceof ChangeSetValidationError || error instanceof RunValidationError) return NextResponse.json({ error: error.issues.join('; ') }, { status: 400 });
    console.error('Error applying Play one-time product offer plan:', error);
    const refused = googleRefusedTokenResponse(error);
    if (refused) return refused;
    const own = googleWriteRefusalResponse(error);
    if (own) return own;
    const status = getErrorStatus(error);
    if (status === 403 || status === 404 || status === 409 || status === 422 || status === 429) {
      const apiError = toApiError(error, 'google');
      return NextResponse.json({ error: apiError.message, ...(typeof apiError.code === 'string' ? { code: apiError.code } : {}) }, { status });
    }
    return NextResponse.json({ error: 'Failed to apply the offer plan' }, { status: 500 });
  }
}
