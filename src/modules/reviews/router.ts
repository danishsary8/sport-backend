import { and, count, desc, eq, sql } from 'drizzle-orm';
import { Router } from 'express';
import { z } from 'zod';
import type { AppContext } from '../../context.js';
import { productReviews, products, users } from '../../db/schema/index.js';
import { AppError } from '../../lib/errors.js';
import { requireRole } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { pick } from '../catalog/i18n.js';
import { PUBLIC_CACHE } from '../catalog/router.js';

/**
 * Product reviews: only customers who bought (and paid for) the product may review it, once each (sending again
 * edits it). New and edited reviews wait for staff to publish them. Staff may reply, publish or hide.
 */

const slugParam = z.object({ slug: z.string().trim().min(1).max(200) });
const reviewBody = z.object({
  rating: z.number().int().min(1).max(5),
  title: z.string().trim().max(80).optional(),
  body: z.string().trim().min(10, 'Write at least a sentence').max(1500),
});
const STATUSES = ['pending', 'published', 'hidden'] as const;

/** "Sok Dara Chan" → "Sok C."; no name → "Customer". Reviews never show phone numbers or emails. */
export function reviewerName(fullName: string | null): string {
  const parts = (fullName ?? '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'Customer';
  if (parts.length === 1) return parts[0]!;
  return `${parts[0]} ${parts.at(-1)!.charAt(0).toUpperCase()}.`;
}

export function reviewsRouter(ctx: AppContext): Router {
  const router = Router();
  const { db } = ctx.database;
  const staff = [...ctx.member, requireRole('staff', 'admin')];

  async function productBySlug(slug: string) {
    const [p] = await db.select({ id: products.id }).from(products).where(and(eq(products.slug, slug), eq(products.status, 'active')));
    if (!p) throw new AppError('not_found', 404, 'Product not found');
    return p;
  }

  /** The size the customer bought, if they bought this product in a paid order that still stands. */
  async function boughtSize(userId: string, phone: string | null, productId: string): Promise<string | null | undefined> {
    const mine = phone ? sql`(o.user_id = ${userId} or (o.user_id is null and o.contact_phone_e164 = ${phone}))` : sql`o.user_id = ${userId}`;
    const r = await db.execute<{ size: string }>(sql`
      select v.size_label as size from orders o join order_items oi on oi.order_id = o.id join variants v on v.id = oi.variant_id
      where ${mine} and v.product_id = ${productId} and o.payment_status = 'paid' and o.status not in ('cancelled', 'expired')
      order by o.created_at desc limit 1`);
    return r.rows.length ? r.rows[0]!.size : undefined;
  }

  router.get('/catalog/products/:slug/reviews', validate({ params: slugParam }), async (req, res) => {
    const product = await productBySlug(String(req.params.slug));
    const [summary, rows] = await Promise.all([
      db.execute<{ rating: number; n: number }>(sql`
        select rating, count(*)::int as n from product_reviews where product_id = ${product.id} and status = 'published' group by rating`),
      db
        .select({ r: productReviews, name: users.fullName })
        .from(productReviews)
        .innerJoin(users, eq(users.id, productReviews.userId))
        .where(and(eq(productReviews.productId, product.id), eq(productReviews.status, 'published')))
        .orderBy(desc(productReviews.createdAt))
        .limit(50),
    ]);
    const distribution = [5, 4, 3, 2, 1].map((stars) => ({ stars, count: summary.rows.find((s) => s.rating === stars)?.n ?? 0 }));
    const total = distribution.reduce((n, d) => n + d.count, 0);
    const average = total ? Math.round((distribution.reduce((n, d) => n + d.stars * d.count, 0) / total) * 10) / 10 : null;
    res.setHeader('Cache-Control', PUBLIC_CACHE);
    res.json({
      summary: { average, count: total, distribution },
      reviews: rows.map(({ r, name }) => ({
        id: r.id,
        rating: r.rating,
        title: r.title,
        body: r.body,
        size: r.size,
        author: reviewerName(name),
        reply: r.reply,
        createdAt: r.createdAt.toISOString(),
      })),
    });
  });

  // The signed-in customer's own review of this product, and whether they may write one.
  router.get('/me/reviews/:slug', ...ctx.member, validate({ params: slugParam }), async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const product = await productBySlug(String(req.params.slug));
    const [own] = await db.select().from(productReviews).where(and(eq(productReviews.productId, product.id), eq(productReviews.userId, req.user!.id)));
    const size = await boughtSize(req.user!.id, req.user!.phoneE164, product.id);
    res.json({
      canReview: size !== undefined,
      review: own ? { id: own.id, rating: own.rating, title: own.title, body: own.body, status: own.status, createdAt: own.createdAt.toISOString() } : null,
    });
  });

  router.put('/me/reviews/:slug', ctx.routeLimit('reviews', 10), ...ctx.member, validate({ params: slugParam, body: reviewBody }), async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const product = await productBySlug(String(req.params.slug));
    const size = await boughtSize(req.user!.id, req.user!.phoneE164, product.id);
    if (size === undefined) throw new AppError('not_a_buyer', 403, 'Only customers who bought this product can review it');
    const { rating, title, body } = req.body as z.infer<typeof reviewBody>;
    const values = { rating, title: title || null, body, size, status: 'pending' as const, updatedAt: sql`now()` };
    const [row] = await db
      .insert(productReviews)
      .values({ productId: product.id, userId: req.user!.id, ...values })
      .onConflictDoUpdate({ target: [productReviews.productId, productReviews.userId], set: values })
      .returning();
    res.json({ review: { id: row!.id, rating: row!.rating, title: row!.title, body: row!.body, status: row!.status, createdAt: row!.createdAt.toISOString() } });
  });

  router.get(
    '/admin/reviews',
    ...staff,
    validate({
      query: z.object({
        status: z.enum(STATUSES).optional(),
        rating: z.coerce.number().int().min(1).max(5).optional(),
        page: z.coerce.number().int().min(1).max(10_000).default(1),
        pageSize: z.coerce.number().int().min(1).max(100).default(25),
      }),
    }),
    async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const q = req.query as unknown as { status?: (typeof STATUSES)[number]; rating?: number; page: number; pageSize: number };
      const where = and(q.status ? eq(productReviews.status, q.status) : undefined, q.rating ? eq(productReviews.rating, q.rating) : undefined) ?? sql`true`;
      const [[total], rows, pending] = await Promise.all([
        db.select({ n: count() }).from(productReviews).where(where),
        db
          .select({ r: productReviews, slug: products.slug, productName: products.nameI18n, name: users.fullName, phone: users.phoneE164, email: users.email })
          .from(productReviews)
          .innerJoin(products, eq(products.id, productReviews.productId))
          .innerJoin(users, eq(users.id, productReviews.userId))
          .where(where)
          .orderBy(desc(productReviews.updatedAt))
          .limit(q.pageSize)
          .offset((q.page - 1) * q.pageSize),
        db.select({ n: count() }).from(productReviews).where(eq(productReviews.status, 'pending')),
      ]);
      res.json({
        reviews: rows.map(({ r, slug, productName, name, phone, email }) => ({
          id: r.id,
          productSlug: slug,
          productName: pick(productName, 'en'),
          customerId: r.userId,
          customer: name ?? phone ?? email ?? 'Customer',
          rating: r.rating,
          title: r.title,
          body: r.body,
          size: r.size,
          status: r.status,
          reply: r.reply,
          createdAt: r.createdAt.toISOString(),
          updatedAt: r.updatedAt.toISOString(),
        })),
        total: total?.n ?? 0,
        pending: pending[0]?.n ?? 0,
      });
    },
  );

  router.patch(
    '/admin/reviews/:id',
    ...staff,
    validate({
      params: z.object({ id: z.string().uuid() }),
      body: z
        .object({ status: z.enum(STATUSES).optional(), reply: z.string().trim().max(1500).nullable().optional() })
        .refine((v) => v.status !== undefined || v.reply !== undefined, { message: 'Nothing to update' }),
    }),
    async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const { status, reply } = req.body as { status?: (typeof STATUSES)[number]; reply?: string | null };
      const [row] = await db
        .update(productReviews)
        .set({
          ...(status ? { status, moderatedBy: req.user!.id, moderatedAt: sql`now()` } : {}),
          ...(reply !== undefined ? { reply: reply || null, repliedBy: reply ? req.user!.id : null, repliedAt: reply ? sql`now()` : null } : {}),
        })
        .where(eq(productReviews.id, String(req.params.id)))
        .returning();
      if (!row) throw new AppError('not_found', 404, 'Review not found');
      res.json({ review: { id: row.id, status: row.status, reply: row.reply } });
    },
  );

  router.delete('/admin/reviews/:id', ...ctx.member, requireRole('admin'), validate({ params: z.object({ id: z.string().uuid() }) }), async (req, res) => {
    const gone = await db.delete(productReviews).where(eq(productReviews.id, String(req.params.id))).returning({ id: productReviews.id });
    if (gone.length === 0) throw new AppError('not_found', 404, 'Review not found');
    res.status(204).end();
  });

  return router;
}
