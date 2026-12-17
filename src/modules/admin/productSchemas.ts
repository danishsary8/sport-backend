import { z } from 'zod';
import { PRODUCT_STATUSES } from '../../db/schema/index.js';

/** Catalog image paths are relative to ASSET_BASE_URL: no scheme, no leading slash, no "..". */
export const imagePath = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .regex(/^[a-z0-9][a-z0-9/_.-]*$/, 'Use a relative path like catalog/name.jpg (lowercase letters, digits, / _ . -)')
  .refine((p) => !p.split('/').includes('..'), 'Must not contain ".."');

const i18n = z.object({ en: z.string().trim().min(1).max(500), km: z.string().trim().max(500).optional() });
const slug = z.string().trim().min(2).max(120).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Use lowercase letters, numbers and dashes');
const priceCents = z.number().int().min(0).max(10_000_000);
/** A "was" price is kept exactly as entered. */
const wasCents = z.number().int().min(0).max(10_000_000);
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const comparePriceOk = (v: { priceCents?: number; compareAtCents?: number | null }) =>
  v.compareAtCents === undefined || v.compareAtCents === null || v.priceCents === undefined || v.compareAtCents > v.priceCents;
const compareMessage = { message: 'Compare-at price must be higher than the price', path: ['compareAtCents'] };

export const variantInput = z
  .object({
    color: z.string().trim().min(1).max(80),
    size: z.string().trim().min(1).max(40),
    sku: z.string().trim().min(2).max(40).regex(/^[A-Z0-9-]+$/, 'Use A-Z, 0-9 and dashes').optional(),
    priceCents,
    compareAtCents: wasCents.nullable().optional(),
  })
  .refine(comparePriceOk, compareMessage);

const productFields = {
  brandSlug: slug,
  categorySlug: slug,
  name: i18n,
  shortName: i18n.nullable(),
  description: i18n.nullable(),
  highlights: z.array(z.string().trim().min(1).max(200)).max(12),
  specs: z.record(z.string(), z.string().max(300)),
  attributes: z.record(z.string(), z.unknown()),
  flags: z.record(z.string(), z.boolean()),
  isCustomizable: z.boolean(),
  heroTagline: z.string().trim().max(120).nullable(),
  status: z.enum(PRODUCT_STATUSES),
};

const productImages = z.array(z.object({ path: imagePath, color: z.string().trim().max(80).optional(), alt: z.string().max(200).optional() })).max(30);

export const createSchema = z.object({
  slug,
  ...productFields,
  shortName: productFields.shortName.optional(),
  description: productFields.description.optional(),
  highlights: productFields.highlights.default([]),
  specs: productFields.specs.default({}),
  attributes: productFields.attributes.default({}),
  flags: productFields.flags.default({}),
  isCustomizable: productFields.isCustomizable.default(false),
  heroTagline: productFields.heroTagline.optional(),
  status: productFields.status.default('draft'),
  colors: z.array(z.object({ name: z.string().trim().min(1).max(80), swatchHex: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional() })).min(1).max(20),
  variants: z.array(variantInput).min(1).max(100),
  images: productImages.default([]),
});

export const patchSchema = z
  .object(productFields)
  .partial()
  .refine((v) => Object.keys(v).length > 0, { message: 'Nothing to update' });

export const variantPatchSchema = z
  .object({ priceCents, compareAtCents: wasCents.nullable(), status: z.enum(['active', 'inactive']) })
  .partial()
  .refine((v) => Object.keys(v).length > 0, { message: 'Nothing to update' });

export const allPricesSchema = z.object({ priceCents, compareAtCents: wasCents.nullable().optional() });
export const colorInput = z.object({ name: z.string().trim().min(1).max(80), swatchHex: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable().optional() });
export const imagesInput = z.object({
  images: productImages,
});

const FLAG_KEYS = ['featured', 'bestSeller', 'newArrival', 'limitedEdition', 'signatureEdition', 'heroSpotlight'] as const;
const bulkIds = z.array(z.string().uuid()).min(1).max(500);
export const bulkSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('sale'), ids: bulkIds, percent: z.number().int().min(5).max(90) }),
  z.object({ action: z.literal('endSale'), ids: bulkIds }),
  z.object({ action: z.literal('category'), ids: bulkIds, category: slug }),
  z.object({ action: z.literal('brand'), ids: bulkIds, brand: slug }),
  z.object({ action: z.literal('flag'), ids: bulkIds, flag: z.enum(FLAG_KEYS), on: z.boolean() }),
]);

export const brandInput = z.object({ slug, name: z.string().trim().min(1).max(80), logoPath: imagePath.nullable().optional() });
export const categoryInput = z.object({ slug, name: i18n, parentSlug: slug.nullable().optional() });
