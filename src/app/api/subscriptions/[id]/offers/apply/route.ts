import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireGoogleAuth } from '@/middleware/auth';
import { googleRefusedTokenResponse } from '@/app/api/_lib/google-error';
import { googleWriteRefusalResponse } from '@/app/api/_lib/google-write-refusal';
import { PlayAdapter } from '@/lib/adapters/play';
import { getErrorStatus, toApiError } from '@/lib/utils/api-error';
import { RequestBudget } from '@/lib/utils/request-budget';
import { googlePlayBasePlanIdSchema, validateAndDecodeSku, ValidationError } from '@/lib/validation';
import {
  applyChangeSet,
  ChangeSetValidationError,
  ConfirmationRequiredError,
  confirmHashSchema,
  isOfferOp,
  isPlayOfferOp,
  parseChangeSet,
  parseRun,
  RunValidationError,
  summarizeRun,
} from '@/lib/pricing';
import { rejectCrossSite, readJsonBody, LARGE_BODY_LIMIT } from '@/lib/request-guard';

const bodySchema = z
  .object({
    /** The base plan the reviewed offer belongs to: every op must be on it */
    basePlanId: googlePlayBasePlanIdSchema,
    changeSet: z.unknown(),
    /** changeSetHash of the plan the user reviewed */
    confirm: confirmHashSchema,
    /** A previous run of this plan, to resume */
    run: z.unknown().optional(),
  })
  .strict();

/**
 * What the web app may apply to a Google Play offer: the edits and state
 * changes its UI plans. Creating offers is CLI-only, and deleting one (drafts
 * only, irreversible) is never applied from the web.
 */
const ALLOWED_KINDS = new Set(['updateOffer', 'updateOfferPrices', 'activateOffer', 'deactivateOffer']);

// POST /api/subscriptions/[id]/offers/apply
// Applies a Play offer plan made by .../offers/plan. Every op must be a Play
// offer edit, activation or deactivation on this subscription's `basePlanId`
// in the signed-in package (X-PK-App), and `confirm` must be the plan's hash.
// The executor checks each offer against Play before sending (an offer changed
// since the plan fails STATE_CHANGED, nothing sent); the response is the run
// log (pricingkit.applyRun).
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const crossSite = rejectCrossSite(request);
  if (crossSite) return crossSite;
  try {
    const auth = requireGoogleAuth(request);
    if (!auth.ok) return auth.response;
    const { tokens, packageName } = auth;

    const { id } = await params;
    let productId: string;
    try {
      productId = validateAndDecodeSku(id);
    } catch (error) {
      if (error instanceof ValidationError) return NextResponse.json({ error: error.message, details: error.details }, { status: 400 });
      throw error;
    }
    const read = await readJsonBody(request, LARGE_BODY_LIMIT);
    if (!read.ok) return read.response;
    const parsed = bodySchema.safeParse(read.body);
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') }, { status: 400 });
    }
    const { basePlanId } = parsed.data;
    const changeSet = parseChangeSet(parsed.data.changeSet);
    const run = parsed.data.run === undefined ? undefined : parseRun(parsed.data.run);

    if (!('packageName' in changeSet.app) || changeSet.app.packageName !== packageName) {
      return NextResponse.json({ error: 'This plan is for a different app than the one you are signed in to' }, { status: 409 });
    }
    if (changeSet.ops.length === 0) return NextResponse.json({ error: 'The plan has nothing to apply' }, { status: 400 });
    for (const op of changeSet.ops) {
      if (!isOfferOp(op) || !isPlayOfferOp(op)) return NextResponse.json({ error: `op ${op.id}: only Google Play offer changes can be applied here` }, { status: 400 });
      if (op.kind === 'deleteOffer') return NextResponse.json({ error: `op ${op.id}: deleting an offer is irreversible and isn't done from the web app (use the pricingkit CLI)` }, { status: 400 });
      if (!ALLOWED_KINDS.has(op.kind)) return NextResponse.json({ error: `op ${op.id}: only offer edits, activations and deactivations can be applied here` }, { status: 400 });
      const product = op.target.product;
      if (product.platform !== 'google' || product.type !== 'subscription' || product.productId !== productId || product.basePlanId !== basePlanId) {
        return NextResponse.json({ error: `op ${op.id} is for another subscription or base plan` }, { status: 400 });
      }
    }

    const budget = new RequestBudget();
    const adapter = new PlayAdapter({ tokens, packageName, budget });
    // A service account reaches every app it was granted: the plan's app and the base plan must be the selected app's
    // (APP_MISMATCH / 404 otherwise). The executor checks again before reading or writing.
    adapter.verifyApp(changeSet.app);
    await adapter.verifyProduct(changeSet.ops[0].target.product);
    const result = await applyChangeSet(changeSet, { adapter, budget, confirm: parsed.data.confirm, verify: true, ...(run ? { run } : {}) });
    const summary = summarizeRun(result);
    // Google refused the token mid-run: answer STORE_REFUSED_TOKEN (Connect prompt) with the run log, so what was written is still shown
    const refusedOp = result.ops.find((r) => r.error && getErrorStatus(r.error) === 401);
    if (refusedOp) {
      const refused = googleRefusedTokenResponse(refusedOp.error, { run: result, summary });
      if (refused) return refused;
    }
    return NextResponse.json({ run: result, summary });
  } catch (error) {
    if (error instanceof ConfirmationRequiredError) return NextResponse.json({ error: error.message }, { status: 409 });
    if (error instanceof ChangeSetValidationError || error instanceof RunValidationError) {
      return NextResponse.json({ error: error.issues.join('; ') }, { status: 400 });
    }
    console.error('Error applying Play offer plan:', error);
    const refused = googleRefusedTokenResponse(error);
    if (refused) return refused;
    const own = googleWriteRefusalResponse(error);
    if (own) return own;
    const status = getErrorStatus(error);
    if (status === 403 || status === 404 || status === 409 || status === 429) {
      const apiError = toApiError(error, 'google');
      return NextResponse.json({ error: apiError.message, ...(typeof apiError.code === 'string' ? { code: apiError.code } : {}) }, { status });
    }
    return NextResponse.json({ error: 'Failed to apply the offer plan' }, { status: 500 });
  }
}
