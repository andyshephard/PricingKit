import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireAppleAuth } from '@/middleware/auth';
import { appleErrorResponse } from '../../../../_lib/error-response';
import { inAppApplyRefusal, issuesText } from '@/app/api/_lib/inapp-offers';
import { AppleAdapter } from '@/lib/adapters/apple';
import { validateAndDecodeAppleProductId, ValidationError } from '@/lib/validation';
import { RequestBudget } from '@/lib/utils/request-budget';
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

// POST /api/apple/products/[id]/offers/apply ([id] = the product ID / SKU)
// Applies an in-app purchase offer code plan made by .../offers/plan: every
// op must be an offer code create, activation or deactivation of this
// product (the plan names the product ID; the in-app purchase is checked
// against the selected app's own list), and `confirm` must be the plan's
// hash. The response is the run log.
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
    const parsed = bodySchema.safeParse(read.body);
    if (!parsed.success) return NextResponse.json({ error: issuesText(parsed.error.issues) }, { status: 400 });
    const changeSet = parseChangeSet(parsed.data.changeSet);
    const run = parsed.data.run === undefined ? undefined : parseRun(parsed.data.run);

    if (!('bundleId' in changeSet.app) || changeSet.app.bundleId !== connection.bundleId) {
      return NextResponse.json({ error: 'This plan is for a different app than the one you are signed in to' }, { status: 409 });
    }
    const refusal = inAppApplyRefusal(changeSet, 'apple.iapOfferCode', (p) => p.platform === 'apple' && p.type === 'inapp' && p.productId === productId);
    if (refusal) return NextResponse.json({ error: refusal }, { status: 400 });

    const budget = new RequestBudget();
    const adapter = new AppleAdapter({ ...connection, budget });
    // API keys reach every app of a team: the in-app purchase must be the selected app's (APP_MISMATCH / 404 otherwise)
    await adapter.verifyProduct(changeSet.ops[0].target.product);
    const result = await applyChangeSet(changeSet, { adapter, budget, confirm: parsed.data.confirm, verify: true, ...(run ? { run } : {}) });
    return NextResponse.json({ run: result, summary: summarizeRun(result) });
  } catch (error) {
    if (error instanceof ConfirmationRequiredError) return NextResponse.json({ error: error.message }, { status: 409 });
    if (error instanceof ChangeSetValidationError || error instanceof RunValidationError) return NextResponse.json({ error: error.issues.join('; ') }, { status: 400 });
    console.error('Error applying in-app purchase offer code plan:', error);
    return appleErrorResponse(error, 'Failed to apply the offer code plan');
  }
}
