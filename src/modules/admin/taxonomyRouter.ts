import { eq, sql } from 'drizzle-orm';
import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/client.js';
import { brands, categories, collections, homeSections } from '../../db/schema/index.js';
import { AppError } from '../../lib/errors.js';
import { requireRole } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { assetUrl } from '../catalog/view.js';
import { imagePath } from './productsRouter.js';

/**
 * Brands and categories for admins: edit, reorder, delete when unused, with product counts.
 * Creating stays in productsRouter (POST /admin/brands, /admin/categories). A changed web address is
 * carried into home sections and collections so their links keep working.
 */

const slug = z.string().trim().min(2).max(120).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Use lowercase letters, numbers and dashes');
const i18n = z.strictObject({ en: z.string().trim().min(1).max(500), km: z.string().trim().max(500).optional() });
const brandPatch = z.strictObject({ slug: slug.optional(), name: z.string().trim().min(1).max(80).optional(), logoPath: imagePath.nullable().optional() });
const categoryPatch = z.strictObject({ slug: slug.optional(), name: i18n.optional(), parentSlug: slug.nullable().optional() });
const orderBody = z.strictObject({ ids: z.array(z.string().uuid()).min(1).max(500) });
const uuid = z.string().uuid();

const isUniqueViolation = (e: unknown): boolean =>
  typeof e === 'object' && e !== null && ((e as { code?: string }).code === '23505' || isUniqueViolation((e as { cause?: unknown }).cause));

type Kind = 'brand' | 'category';
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

/** Rewrites a slug inside home section payloads and collection rules. Pure, so it is easy to test. */
export function renameInPayload(kind: Kind, payload: Record<string, unknown>, from: string, to: string): Record<string, unknown> {
  const out: Record<string, unknown> = { ...payload };
  const listKey = kind === 'brand' ? 'brands' : 'categories';
  if (Array.isArray(out[listKey])) out[listKey] = (out[listKey] as unknown[]).map((v) => (v === from ? to : v));
  for (const key of ['link', 'query'] as const) {
    if (out[key] && typeof out[key] === 'object') out[key] = renameInRule(kind, out[key] as Record<string, unknown>, from, to);
  }
  return out;
}

export function renameInRule(kind: Kind, rule: Record<string, unknown>, from: string, to: string): Record<string, unknown> {
  const out: Record<string, unknown> = { ...rule };
  const v = out[kind];
  if (v === from) out[kind] = to;
  else if (Array.isArray(v)) out[kind] = v.map((x) => (x === from ? to : x));
  return out;
}

async function carrySlug(tx: Tx, kind: Kind, from: string, to: string) {
  if (from === to) return;
  for (const s of await tx.select().from(homeSections)) {
    const next = renameInPayload(kind, s.payload, from, to);
    if (JSON.stringify(next) !== JSON.stringify(s.payload)) await tx.update(homeSections).set({ payload: next }).where(eq(homeSections.id, s.id));
  }
  for (const c of await tx.select().from(collections)) {
    const next = renameInRule(kind, c.rule, from, to);
    if (JSON.stringify(next) !== JSON.stringify(c.rule)) await tx.update(collections).set({ rule: next }).where(eq(collections.id, c.id));
  }
}

export function adminTaxonomyRouter(ctx: AppContext): Router {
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
  const idParam = (raw: unknown) => {
    const r = uuid.safeParse(raw);
    if (!r.success) throw new AppError('not_found', 404, 'Not found');
    return r.data;
  };
  const taken = (what: string) => (e: unknown) => {
    if (isUniqueViolation(e)) throw new AppError('slug_taken', 409, `Another ${what} already uses that web address`);
    throw e;
  };

  router.get('/admin/taxonomy', ...admin, async (_req, res) => {
    const [b, c] = await Promise.all([
      db.execute<{ id: string; slug: string; name: string; logo_path: string | null; sort: number; products: number }>(sql`
        select b.id, b.slug, b.name, b.logo_path, b.sort, count(p.id)::int as products
        from brands b left join products p on p.brand_id = b.id
        group by b.id order by b.sort, b.name`),
      db.execute<{ id: string; slug: string; name_i18n: { en: string; km?: string }; parent_slug: string | null; sort: number; products: number; children: number }>(sql`
        select c.id, c.slug, c.name_i18n, parent.slug as parent_slug, c.sort,
          (select count(*)::int from products p where p.category_id = c.id) as products,
          (select count(*)::int from categories k where k.parent_id = c.id) as children
        from categories c left join categories parent on parent.id = c.parent_id
        order by c.sort, c.slug`),
    ]);
    res.json({
      brands: b.rows.map((r) => ({ id: r.id, slug: r.slug, name: r.name, logoPath: r.logo_path, logoUrl: assetUrl(ctx.config.assetBaseUrl, r.logo_path), sort: r.sort, products: r.products })),
      categories: c.rows.map((r) => ({ id: r.id, slug: r.slug, name: r.name_i18n, parentSlug: r.parent_slug, sort: r.sort, products: r.products, children: r.children })),
    });
  });

  // ---- Brands ----
  router.patch('/admin/brands/:id', ...admin, validate({ body: brandPatch }), async (req, res) => {
    const id = idParam(req.params.id);
    const body = req.body as z.infer<typeof brandPatch>;
    const brand = await db
      .transaction(async (tx) => {
        const [current] = await tx.select().from(brands).where(eq(brands.id, id)).for('update');
        if (!current) throw new AppError('not_found', 404, 'Brand not found');
        const [row] = await tx
          .update(brands)
          .set({ ...(body.slug ? { slug: body.slug } : {}), ...(body.name ? { name: body.name } : {}), ...(body.logoPath !== undefined ? { logoPath: body.logoPath } : {}) })
          .where(eq(brands.id, id))
          .returning();
        if (body.slug) await carrySlug(tx, 'brand', current.slug, body.slug);
        return row!;
      })
      .catch(taken('brand'));
    ctx.logger.info({ actorId: req.user!.id, brandId: id, fields: Object.keys(body) }, 'Brand updated');
    res.json({ brand });
  });

  router.delete('/admin/brands/:id', ...admin, async (req, res) => {
    const id = idParam(req.params.id);
    const r = await db.execute<{ n: number }>(sql`select count(*)::int as n from products where brand_id = ${id}`);
    const n = r.rows[0]?.n ?? 0;
    if (n > 0) throw new AppError('in_use', 409, `${n} product${n === 1 ? ' uses' : 's use'} this brand. Move them to another brand first.`);
    const gone = await db.delete(brands).where(eq(brands.id, id)).returning({ id: brands.id });
    if (gone.length === 0) throw new AppError('not_found', 404, 'Brand not found');
    ctx.logger.info({ actorId: req.user!.id, brandId: id }, 'Brand deleted');
    res.status(204).end();
  });

  router.put('/admin/brands/order', ...admin, validate({ body: orderBody }), async (req, res) => {
    const { ids } = req.body as z.infer<typeof orderBody>;
    await reorder(db, 'brands', ids);
    res.json({ ids });
  });

  // ---- Categories ----
  router.patch('/admin/categories/:id', ...admin, validate({ body: categoryPatch }), async (req, res) => {
    const id = idParam(req.params.id);
    const body = req.body as z.infer<typeof categoryPatch>;
    const category = await db
      .transaction(async (tx) => {
        const [current] = await tx.select().from(categories).where(eq(categories.id, id)).for('update');
        if (!current) throw new AppError('not_found', 404, 'Category not found');
        let parentId: string | null | undefined;
        if (body.parentSlug !== undefined) {
          if (body.parentSlug === null) parentId = null;
          else {
            const all = await tx.select({ id: categories.id, slug: categories.slug, parentId: categories.parentId }).from(categories);
            const parent = all.find((c) => c.slug === body.parentSlug);
            if (!parent) throw new AppError('validation_failed', 400, 'Validation failed', [{ path: 'parentSlug', message: 'Not found' }]);
            // Walking up from the new parent must never reach this category.
            for (let at: string | null = parent.id, steps = 0; at && steps < 50; steps++) {
              if (at === id) throw new AppError('validation_failed', 400, 'Validation failed', [{ path: 'parentSlug', message: 'A category cannot sit inside itself' }]);
              at = all.find((c) => c.id === at)?.parentId ?? null;
            }
            parentId = parent.id;
          }
        }
        const [row] = await tx
          .update(categories)
          .set({ ...(body.slug ? { slug: body.slug } : {}), ...(body.name ? { nameI18n: body.name } : {}), ...(parentId !== undefined ? { parentId } : {}) })
          .where(eq(categories.id, id))
          .returning();
        if (body.slug) await carrySlug(tx, 'category', current.slug, body.slug);
        return row!;
      })
      .catch(taken('category'));
    ctx.logger.info({ actorId: req.user!.id, categoryId: id, fields: Object.keys(body) }, 'Category updated');
    res.json({ category });
  });

  router.delete('/admin/categories/:id', ...admin, async (req, res) => {
    const id = idParam(req.params.id);
    const r = await db.execute<{ products: number; children: number }>(sql`
      select (select count(*)::int from products where category_id = ${id}) as products,
             (select count(*)::int from categories where parent_id = ${id}) as children`);
    const { products = 0, children = 0 } = r.rows[0] ?? {};
    if (products > 0) throw new AppError('in_use', 409, `${products} product${products === 1 ? ' is' : 's are'} in this category. Move them first.`);
    if (children > 0) throw new AppError('in_use', 409, 'This category has sub-categories. Move or delete them first.');
    const gone = await db.delete(categories).where(eq(categories.id, id)).returning({ id: categories.id });
    if (gone.length === 0) throw new AppError('not_found', 404, 'Category not found');
    ctx.logger.info({ actorId: req.user!.id, categoryId: id }, 'Category deleted');
    res.status(204).end();
  });

  router.put('/admin/categories/order', ...admin, validate({ body: orderBody }), async (req, res) => {
    const { ids } = req.body as z.infer<typeof orderBody>;
    await reorder(db, 'categories', ids);
    res.json({ ids });
  });

  return router;
}

/** Sets sort = position for every id; the list must be exactly the table's rows. */
async function reorder(db: Db, table: 'brands' | 'categories', ids: string[]) {
  if (new Set(ids).size !== ids.length) throw new AppError('validation_failed', 400, 'Each item may appear once');
  const t = table === 'brands' ? brands : categories;
  await db.transaction(async (tx) => {
    const existing = await tx.select({ id: t.id }).from(t);
    const known = new Set(existing.map((r) => r.id));
    if (existing.length !== ids.length || !ids.every((i) => known.has(i))) throw new AppError('list_changed', 409, 'The list changed. Reload and try again.');
    for (const [i, id] of ids.entries()) await tx.update(t).set({ sort: i + 1 }).where(eq(t.id, id));
  });
}
