// Shared by the in-app purchase offer routes (PRI-253):
//   Google Play one-time products: /api/products/[sku]/offers(/plan|/apply)
//   App Store in-app purchases:    /api/apple/products/[id]/offers(/plan|/apply)
// Request bodies and the check of what a web apply may send. Each route still
// calls rejectCrossSite, readJsonBody and require*Auth itself (route guards).

import { z } from 'zod';
import {
  APPLE_IAP_OFFER_CODE_ELIGIBILITIES,
  isDecimalString,
  isInAppOfferOp,
  isOfferOp,
  isRfc3339Timestamp,
  MAX_PLAY_OFFER_TAGS,
  MAX_PLAY_REDEMPTION_LIMIT,
  normalizeDecimal,
  PLAY_OFFER_TAG_PATTERN,
  SPEC_ROUNDINGS,
  strategyOfferRuleSchema,
  type ChangeSet,
  type InAppOfferKind,
  type InAppOfferSpec,
} from '@/lib/pricing';

const decimal = z
  .string()
  .max(24)
  .refine((v) => isDecimalString(v), { message: 'must be a plain decimal string such as "4.99"' })
  .transform((v) => normalizeDecimal(v));
const territory = z.string().regex(/^[A-Z]{2}$/, 'territory must be ISO 3166-1 alpha-2, e.g. "GB"');
const amounts = z.record(territory, decimal).refine((r) => Object.keys(r).length > 0 && Object.keys(r).length <= 250, { message: 'give between 1 and 250 territories' });
const time = z.string().max(40).refine(isRfc3339Timestamp, { message: 'must be an RFC 3339 timestamp such as "2027-01-31T00:00:00Z"' }).nullable().optional();
const offerKey = z.string().min(1).max(200);

/**
 * The pricing a web dialog can ask for (a subset of the shared OfferPricingRule; in-app offers price per purchase):
 * percent of current, fixed per territory, or (PRI-257) an index strategy, with the optional rounding
 */
const rounding = z.enum(SPEC_ROUNDINGS).optional();
const percentSchema = z
  .object({ type: z.literal('percentOfCurrent'), percent: decimal, snap: z.enum(['nearest', 'floor', 'ceil']).optional(), rounding })
  .strict()
  .transform((p) => ({ type: 'percentOfCurrent' as const, percent: p.percent, basis: 'perPeriod' as const, snap: p.snap ?? ('floor' as const), ...(p.rounding ? { rounding: p.rounding } : {}) }));
const fixedSchema = z.object({ type: z.literal('fixed'), prices: amounts, rounding }).strict();
const applePricingSchema = z.union([percentSchema, fixedSchema, strategyOfferRuleSchema]);
const playPricingSchema = z.union([
  percentSchema,
  fixedSchema,
  strategyOfferRuleSchema,
  z.object({ type: z.literal('play.relativeDiscount'), fraction: decimal }).strict(),
  z.object({ type: z.literal('play.absoluteDiscount'), amounts }).strict(),
]);

const lifecycleSchema = z.object({ action: z.enum(['activate', 'deactivate']), offer: offerKey }).strict();

export const playInAppPlanBodySchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('create'),
      id: offerKey,
      pricing: playPricingSchema,
      territories: z.array(territory).min(1).max(250).optional(),
      state: z.enum(['ACTIVE', 'DRAFT']).optional(),
      tags: z.array(z.string().regex(PLAY_OFFER_TAG_PATTERN, 'a tag starts with a lower-case letter; lower-case letters, digits and hyphens only, at most 20 characters')).max(MAX_PLAY_OFFER_TAGS).optional(),
      startTime: time,
      endTime: time,
      redemptionLimit: z.number().int().min(1).max(MAX_PLAY_REDEMPTION_LIMIT).nullable().optional(),
    })
    .strict(),
  lifecycleSchema,
]);

export const appleInAppPlanBodySchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('create'),
      id: offerKey,
      pricing: applePricingSchema,
      territories: z.array(territory).min(1).max(250).optional(),
      eligibilities: z.array(z.enum(APPLE_IAP_OFFER_CODE_ELIGIBILITIES)).min(1),
    })
    .strict(),
  lifecycleSchema,
]);

type PlayCreate = Extract<z.infer<typeof playInAppPlanBodySchema>, { action: 'create' }>;
type AppleCreate = Extract<z.infer<typeof appleInAppPlanBodySchema>, { action: 'create' }>;

/** The offer plan spec entry a web create asks for */
export function playCreateSpec(productId: string, body: PlayCreate): InAppOfferSpec {
  return {
    id: body.id,
    kind: 'play.oneTimeOffer',
    product: productId,
    pricing: body.pricing,
    territories: body.territories ?? 'all',
    play: {
      ...(body.state ? { state: body.state } : {}),
      ...(body.tags ? { tags: body.tags } : {}),
      ...(body.startTime !== undefined ? { startTime: body.startTime } : {}),
      ...(body.endTime !== undefined ? { endTime: body.endTime } : {}),
      ...(body.redemptionLimit !== undefined ? { redemptionLimit: body.redemptionLimit } : {}),
    },
  };
}

export function appleCreateSpec(productId: string, body: AppleCreate): InAppOfferSpec {
  return {
    id: body.id,
    kind: 'apple.iapOfferCode',
    product: productId,
    pricing: body.pricing,
    territories: body.territories ?? 'all',
    apple: { eligibilities: body.eligibilities },
  };
}

export const issuesText = (issues: Array<{ path: PropertyKey[]; message: string }>) => issues.map((i) => `${i.path.map(String).join('.') || 'body'}: ${i.message}`).join('; ');

/**
 * What a web apply may send for one in-app purchase: offer creates, edits,
 * activations and deactivations of this product's offers of `kind`, never a
 * delete (irreversible: CLI only) or anything else. Returns the refusal, or
 * null when every op passes.
 */
export function inAppApplyRefusal(changeSet: ChangeSet, kind: InAppOfferKind, sameProduct: (product: ChangeSet['ops'][number]['target']['product']) => boolean): string | null {
  if (changeSet.ops.length === 0) return 'The plan has nothing to apply';
  for (const op of changeSet.ops) {
    if (!isOfferOp(op) || !isInAppOfferOp(op) || op.target.offer.kind !== kind) return `op ${op.id}: only offers on this in-app purchase can be applied here`;
    if (op.kind === 'deleteOffer') return `op ${op.id}: deleting an offer is irreversible and isn't done from the web app (use the pricingkit CLI)`;
    if (!sameProduct(op.target.product)) return `op ${op.id} is for another product`;
  }
  return null;
}
