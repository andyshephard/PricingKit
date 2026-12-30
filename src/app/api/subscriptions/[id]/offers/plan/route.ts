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
  ChangeSetValidationError,
  isDecimalString,
  isRfc3339Timestamp,
  MAX_PLAY_OFFER_TAGS,
  normalizeDecimal,
  PLAY_OFFER_ID_PATTERN,
  PLAY_OFFER_TAG_PATTERN,
  PlayOfferLifecycleError,
  playTargetingSchema,
  SPEC_ROUNDINGS,
  strategyOfferRuleSchema,
  type PlayOfferEdit,
  type ProductRef,
} from '@/lib/pricing';
import { rejectCrossSite, readJsonBody, LARGE_BODY_LIMIT } from '@/lib/request-guard';
import { withLiveRates } from '@/app/api/_lib/offer-strategy-rates';

const decimal = z
  .string()
  .max(24)
  .refine((v) => isDecimalString(v), { message: 'must be a plain decimal string such as "4.99"' })
  .transform((v) => normalizeDecimal(v));
const region = z.string().regex(/^[A-Z]{2}$/, 'region must be ISO 3166-1 alpha-2, e.g. "GB"');
const amounts = z.record(region, decimal).refine((r) => Object.keys(r).length > 0 && Object.keys(r).length <= 250, { message: 'give between 1 and 250 regions' });
const time = z.string().max(40).refine(isRfc3339Timestamp, { message: 'must be an RFC 3339 timestamp such as "2027-01-31T00:00:00Z"' }).nullable().optional();

const rounding = z.enum(SPEC_ROUNDINGS).optional();

/** One phase of the edit, in the offer's phase order (strategy and rounding: the shared offer pricing picker, PRI-257) */
const phaseSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('keep') }).strict(),
  z
    .object({ type: z.literal('percentOfCurrent'), percent: decimal, basis: z.enum(['perPeriod', 'totalOverDuration']).optional(), rounding })
    .strict()
    .transform((p) => ({ ...p, snap: 'nearest' as const })),
  z.object({ type: z.literal('fixed'), prices: amounts, rounding }).strict(),
  strategyOfferRuleSchema,
  z.object({ type: z.literal('play.relativeDiscount'), fraction: decimal }).strict(),
  z.object({ type: z.literal('play.absoluteDiscount'), amounts }).strict(),
  z.object({ type: z.literal('free') }).strict(),
]);

const offerRef = { basePlanId: googlePlayBasePlanIdSchema, offerId: z.string().regex(PLAY_OFFER_ID_PATTERN, 'not a Play offer ID') };

const bodySchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('edit'),
      ...offerRef,
      phases: z.array(phaseSchema).min(1).max(2).optional(),
      addRegions: z.array(region).max(250).optional(),
      tags: z.array(z.string().regex(PLAY_OFFER_TAG_PATTERN, 'a tag starts with a lower-case letter; lower-case letters, digits and hyphens only, at most 20 characters')).max(MAX_PLAY_OFFER_TAGS).optional(),
      targeting: playTargetingSchema.optional(),
      startTime: time,
      endTime: time,
      allowTagRemoval: z.boolean().optional(),
    })
    .strict(),
  z.object({ action: z.enum(['activate', 'deactivate']), ...offerRef }).strict(),
]);

// POST /api/subscriptions/[id]/offers/plan
// Dry run for the web app's Edit / Activate / Deactivate on an existing Google
// Play offer of the selected app (X-PK-App): reads the base plan, its offers
// and (percent-of-current phases) Play's own prices, and returns the plan
// (pricingkit.changeset), its hash (what an apply must confirm) and the
// preview entry. Reads only; one request budget per request.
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
    const body = parsed.data;
    const product: ProductRef = { platform: 'google', type: 'subscription', productId, basePlanId: body.basePlanId };
    const app = { packageName };
    const adapter = new PlayAdapter({ tokens, packageName, budget: new RequestBudget() });
    let plan;
    if (body.action === 'edit') {
      const edit: PlayOfferEdit = {
        key: body.offerId,
        // A strategy phase is priced at the operator's exchange rates, as the bulk modals are (fallback table without them)
        ...(body.phases ? { phases: await withLiveRates(body.phases) } : {}),
        ...(body.addRegions ? { addRegions: body.addRegions } : {}),
        ...(body.tags ? { tags: body.tags } : {}),
        ...(body.targeting ? { targeting: body.targeting } : {}),
        ...(body.startTime !== undefined ? { startTime: body.startTime } : {}),
        ...(body.endTime !== undefined ? { endTime: body.endTime } : {}),
        ...(body.allowTagRemoval ? { allowTagRemoval: true } : {}),
      };
      plan = await adapter.planOfferEdit({ app, product, edit });
    } else {
      plan = await adapter.planOfferLifecycle({ app, product, key: body.offerId, action: body.action });
    }
    return NextResponse.json({ changeSet: plan.changeSet, hash: plan.hash, entry: plan.entries[0] });
  } catch (error) {
    if (error instanceof PlayOfferLifecycleError) return NextResponse.json({ error: error.message }, { status: 422 });
    if (error instanceof ChangeSetValidationError) return NextResponse.json({ error: error.issues.join('; ') }, { status: 422 });
    console.error('Error planning Play offer change:', error);
    const refused = googleRefusedTokenResponse(error);
    if (refused) return refused;
    const own = googleWriteRefusalResponse(error);
    if (own) return own;
    const status = getErrorStatus(error);
    if (status === 403 || status === 404 || status === 409 || status === 422 || status === 429) {
      const apiError = toApiError(error, 'google');
      return NextResponse.json({ error: apiError.message, ...(typeof apiError.code === 'string' ? { code: apiError.code } : {}) }, { status });
    }
    return NextResponse.json({ error: 'Failed to plan the offer change' }, { status: 500 });
  }
}
