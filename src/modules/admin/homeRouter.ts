import { asc, eq, sql } from 'drizzle-orm';
import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import type { AppContext } from '../../context.js';
import { brands, categories, collections, homeSections } from '../../db/schema/index.js';
import { AppError } from '../../lib/errors.js';
import { requireRole } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { catalogFilterShape, SORTS } from '../catalog/listing.js';

/**
 * The home page editor and collections, for admins: sections (hero, product rail, category grid,
 * brand row) with their order, on/off switch and optional time window, plus the collections that
 * rails and heroes link to.
 */

const text = (max: number) => z.string().trim().max(max);
const i18n = (max: number) => z.strictObject({ en: text(max).min(1), km: text(max).optional() });
const optionalI18n = (max: number) => z.strictObject({ en: text(max), km: text(max).optional() }).optional();
const slug = z.string().trim().regex(/^[a-z0-9-]{1,80}$/, 'Lowercase letters, numbers and dashes');

/** Where a hero sends people: exactly one target. */
const link = z
  .strictObject({ collection: slug.optional(), category: slug.optional(), brand: slug.optional(), product: slug.optional() })
  .refine((l) => Object.values(l).filter(Boolean).length <= 1, { message: 'Pick one link target' });

/** A rail or collection rule: only the listing's own filter names, with simple values. */
const filterKeys = Object.keys(catalogFilterShape);
const ruleValue = z.union([z.string().trim().max(100), z.array(z.string().trim().max(60)).max(30), z.number(), z.boolean()]);
const rule = z
  .record(z.string(), ruleValue)
  .refine((r) => Object.keys(r).every((k) => filterKeys.includes(k) || k === 'sort'), { message: `Allowed fields: ${filterKeys.join(', ')}, sort` });

export const SECTION_PAYLOADS = {
  hero: z.strictObject({
    title: i18n(120),
    subtitle: optionalI18n(200),
    imagePath: z.string().trim().max(2000).nullable().optional(),
    link: link.optional(),
  }),
  product_rail: z.strictObject({
    title: i18n(80),
    query: rule.and(z.object({ sort: z.enum(SORTS).optional() })),
  }),
  category_grid: z.strictObject({ title: i18n(80), categories: z.array(slug).min(1).max(12) }),
  brand_row: z.strictObject({ title: i18n(80), brands: z.array(slug).min(1).max(20) }),
} as const;

type SectionType = keyof typeof SECTION_PAYLOADS;
const sectionType = z.enum(Object.keys(SECTION_PAYLOADS) as [SectionType, ...SectionType[]]);
const when = z.string().datetime({ offset: true }).nullable().optional();

const sectionBody = z.strictObject({
  type: sectionType,
  payload: z.record(z.string(), z.unknown()),
  active: z.boolean().optional(),
  startsAt: when,
  endsAt: when,
});
const sectionPatch = sectionBody.omit({ type: true }).partial();

const collectionBody = z.strictObject({
  slug,
  name: i18n(80),
  description: optionalI18n(500).nullable(),
  rule: rule.optional(),
  active: z.boolean().optional(),
});
const collectionPatch = collectionBody.partial();
const orderBody = z.strictObject({ ids: z.array(z.string().uuid()).min(1).max(100) });

function fail(issues: z.ZodIssue[], prefix = ''): never {
  throw new AppError('validation_failed', 400, 'Validation failed', issues.map((i) => ({ path: [prefix, ...i.path].filter(Boolean).join('.'), message: i.message })));
}

function parse<T extends z.ZodTypeAny>(schema: T, value: unknown, prefix = ''): z.infer<T> {
  const r = schema.safeParse(value);
  if (!r.success) fail(r.error.issues, prefix);
  return r.data;
}

function checkWindow(startsAt?: string | null, endsAt?: string | null) {
  if (startsAt && endsAt && new Date(endsAt) <= new Date(startsAt)) {
    throw new AppError('validation_failed', 400, 'Validation failed', [{ path: 'endsAt', message: 'The end must be after the start' }]);
  }
}

const isUniqueViolation = (e: unknown): boolean => typeof e === 'object' && e !== null && ((e as { code?: string }).code === '23505' || isUniqueViolation((e as { cause?: unknown }).cause));

export function adminHomeRouter(ctx: AppContext): Router {
  const router = Router();
  const { db } = ctx.database;
  const admin: RequestHandler[] = [
    (_req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      next();
    },
    ...ctx.member,
    requireRole('admin'),
  ];
  const id = (raw: unknown) => parse(z.string().uuid(), raw, 'id');

  // Every section (live, off and scheduled) plus what the pickers need.
  router.get('/admin/home', ...admin, async (_req, res) => {
    const [sections, cats, brandRows, cols] = await Promise.all([
      db.select().from(homeSections).orderBy(asc(homeSections.sort), asc(homeSections.id)),
      db.select({ slug: categories.slug, name: categories.nameI18n }).from(categories).orderBy(asc(categories.sort), asc(categories.slug)),
      db.select({ slug: brands.slug, name: brands.name }).from(brands).orderBy(asc(brands.sort), asc(brands.name)),
      db.select({ slug: collections.slug, name: collections.nameI18n, active: collections.active }).from(collections).orderBy(asc(collections.sort), asc(collections.slug)),
    ]);
    res.json({
      sections,
      options: {
        categories: cats.map((c) => ({ slug: c.slug, name: c.name.en })),
        brands: brandRows,
        collections: cols.map((c) => ({ slug: c.slug, name: c.name.en, active: c.active })),
      },
    });
  });

  router.post('/admin/home/sections', ...admin, validate({ body: sectionBody }), async (req, res) => {
    const body = req.body as z.infer<typeof sectionBody>;
    const payload = parse(SECTION_PAYLOADS[body.type], body.payload, 'payload');
    checkWindow(body.startsAt, body.endsAt);
    const [row] = await db
      .insert(homeSections)
      .values({
        type: body.type,
        payload,
        active: body.active ?? true,
        startsAt: body.startsAt ? new Date(body.startsAt) : null,
        endsAt: body.endsAt ? new Date(body.endsAt) : null,
        sort: sql`coalesce((select max(sort) from home_sections), 0) + 1`,
      })
      .returning();
    ctx.logger.info({ actorId: req.user!.id, sectionId: row!.id, type: body.type }, 'Home section added');
    res.status(201).json(row);
  });

  router.patch('/admin/home/sections/:id', ...admin, validate({ body: sectionPatch }), async (req, res) => {
    const sectionId = id(req.params.id);
    const body = req.body as z.infer<typeof sectionPatch>;
    const [current] = await db.select().from(homeSections).where(eq(homeSections.id, sectionId));
    if (!current) throw new AppError('not_found', 404, 'Section not found');
    const set: Partial<typeof homeSections.$inferInsert> = {};
    if (body.payload !== undefined) set.payload = parse(SECTION_PAYLOADS[current.type], body.payload, 'payload');
    if (body.active !== undefined) set.active = body.active;
    if (body.startsAt !== undefined) set.startsAt = body.startsAt ? new Date(body.startsAt) : null;
    if (body.endsAt !== undefined) set.endsAt = body.endsAt ? new Date(body.endsAt) : null;
    const startsAt = set.startsAt !== undefined ? set.startsAt : current.startsAt;
    const endsAt = set.endsAt !== undefined ? set.endsAt : current.endsAt;
    checkWindow(startsAt?.toISOString(), endsAt?.toISOString());
    if (Object.keys(set).length === 0) return res.json(current);
    const [row] = await db.update(homeSections).set(set).where(eq(homeSections.id, sectionId)).returning();
    ctx.logger.info({ actorId: req.user!.id, sectionId, fields: Object.keys(set) }, 'Home section updated');
    res.json(row);
  });

  router.delete('/admin/home/sections/:id', ...admin, async (req, res) => {
    const sectionId = id(req.params.id);
    const gone = await db.delete(homeSections).where(eq(homeSections.id, sectionId)).returning({ id: homeSections.id });
    if (gone.length === 0) throw new AppError('not_found', 404, 'Section not found');
    ctx.logger.info({ actorId: req.user!.id, sectionId }, 'Home section removed');
    res.status(204).end();
  });

  // The whole order at once: every section id, top to bottom.
  router.put('/admin/home/order', ...admin, validate({ body: orderBody }), async (req, res) => {
    const { ids } = req.body as z.infer<typeof orderBody>;
    if (new Set(ids).size !== ids.length) throw new AppError('validation_failed', 400, 'Each section may appear once');
    await db.transaction(async (tx) => {
      const existing = await tx.select({ id: homeSections.id }).from(homeSections);
      const known = new Set(existing.map((r) => r.id));
      if (existing.length !== ids.length || !ids.every((i) => known.has(i))) {
        throw new AppError('sections_changed', 409, 'The sections changed. Reload and try again.');
      }
      for (const [i, sectionId] of ids.entries()) await tx.update(homeSections).set({ sort: i + 1 }).where(eq(homeSections.id, sectionId));
    });
    ctx.logger.info({ actorId: req.user!.id, count: ids.length }, 'Home sections reordered');
    res.json({ ids });
  });

  // Collections.
  router.get('/admin/collections', ...admin, async (_req, res) => {
    const rows = await db.select().from(collections).orderBy(asc(collections.sort), asc(collections.slug));
    res.json({ collections: rows.map((c) => ({ id: c.id, slug: c.slug, name: c.nameI18n, description: c.descriptionI18n, rule: c.rule, sort: c.sort, active: c.active })) });
  });

  router.post('/admin/collections', ...admin, validate({ body: collectionBody }), async (req, res) => {
    const body = req.body as z.infer<typeof collectionBody>;
    try {
      const [row] = await db
        .insert(collections)
        .values({
          slug: body.slug,
          nameI18n: body.name,
          descriptionI18n: body.description ?? null,
          rule: body.rule ?? {},
          active: body.active ?? true,
          sort: sql`coalesce((select max(sort) from collections), 0) + 1`,
        })
        .returning();
      ctx.logger.info({ actorId: req.user!.id, slug: body.slug }, 'Collection added');
      res.status(201).json(row);
    } catch (e) {
      if (isUniqueViolation(e)) throw new AppError('slug_taken', 409, 'A collection already uses that web address');
      throw e;
    }
  });

  router.patch('/admin/collections/:id', ...admin, validate({ body: collectionPatch }), async (req, res) => {
    const collectionId = id(req.params.id);
    const body = req.body as z.infer<typeof collectionPatch>;
    const set: Partial<typeof collections.$inferInsert> = {};
    if (body.slug !== undefined) set.slug = body.slug;
    if (body.name !== undefined) set.nameI18n = body.name;
    if (body.description !== undefined) set.descriptionI18n = body.description ?? null;
    if (body.rule !== undefined) set.rule = body.rule;
    if (body.active !== undefined) set.active = body.active;
    if (Object.keys(set).length === 0) throw new AppError('validation_failed', 400, 'Nothing to change');
    try {
      const [row] = await db.update(collections).set(set).where(eq(collections.id, collectionId)).returning();
      if (!row) throw new AppError('not_found', 404, 'Collection not found');
      ctx.logger.info({ actorId: req.user!.id, collectionId, fields: Object.keys(set) }, 'Collection updated');
      res.json(row);
    } catch (e) {
      if (isUniqueViolation(e)) throw new AppError('slug_taken', 409, 'A collection already uses that web address');
      throw e;
    }
  });

  return router;
}
