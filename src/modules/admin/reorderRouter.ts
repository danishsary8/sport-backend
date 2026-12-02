import { sql } from 'drizzle-orm';
import { Router } from 'express';
import { z } from 'zod';
import type { AppContext } from '../../context.js';
import { requireRole } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { DEFAULT_LOW_STOCK_UNITS } from '../../jobs/lowStock.js';
import { assertBranchExists } from './branchAccess.js';
import { cell } from './productsCsv.js';

/**
 * What to reorder: sizes of active products at or under the low-stock line, with how fast they sell
 * (online orders and counter sales over the last N days), days of stock left and a suggested quantity
 * that covers the next `cover` days. Staff tied to a store see their store only.
 */

const query = z.object({
  branch: z.string().trim().max(40).optional(),
  threshold: z.coerce.number().int().min(0).max(100).optional(),
  days: z.coerce.number().int().min(7).max(180).default(30),
  cover: z.coerce.number().int().min(7).max(180).default(30),
  format: z.enum(['json', 'csv']).default('json'),
});

export interface ReorderRow {
  variantId: string;
  productId: string;
  name: string;
  slug: string;
  brand: string | null;
  size: string;
  sku: string;
  available: number;
  sold: number;
  perDay: number;
  daysLeft: number | null;
  suggested: number;
}

/** How many to order so stock lasts `cover` days and stays above the line; never negative. */
export function suggestQty(available: number, sold: number, days: number, cover: number, threshold: number): number {
  const perDay = sold / days;
  const target = Math.ceil(perDay * cover) + threshold;
  return Math.max(0, target - available, available <= threshold && sold === 0 ? threshold + 1 - available : 0);
}

export function adminReorderRouter(ctx: AppContext): Router {
  const router = Router();
  const { db } = ctx.database;

  router.get('/admin/stock/reorder', ...ctx.member, requireRole('staff', 'admin'), validate({ query }), async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const q = req.query as unknown as z.infer<typeof query>;
    const user = req.user!;
    const branch = user.role === 'staff' && user.staffBranchId ? user.staffBranchId : q.branch;
    if (branch) await assertBranchExists(db, branch, 'branch');
    const setting = await db.execute<{ units: number | null }>(sql`select (value->>'units')::int as units from settings where key = 'low_stock_alert'`);
    const threshold = q.threshold ?? (setting.rows[0]?.units || DEFAULT_LOW_STOCK_UNITS);
    const inBranch = (col: string) => (branch ? sql`and ${sql.raw(col)} = ${branch}` : sql``);

    const rows = await db.execute<{ variant_id: string; product_id: string; name: string; slug: string; brand: string | null; size: string; sku: string; available: number; sold: number }>(sql`
      with avail as (
        select s.variant_id, greatest(coalesce(sum(s.on_hand - s.reserved), 0), 0)::int as available
        from stock s where true ${inBranch('s.branch_id')} group by s.variant_id
      ), sold as (
        select m.variant_id, coalesce(sum(-m.delta_on_hand), 0)::int as sold
        from stock_movements m
        where m.reason in ('order_commit', 'store_sale', 'order_cancel') and m.created_at >= now() - make_interval(days => ${q.days}::int) ${inBranch('m.branch_id')}
        group by m.variant_id
      )
      select v.id as variant_id, p.id as product_id, coalesce(p.name_i18n->>'en', p.slug) as name, p.slug, b.name as brand,
        v.size_label as size, v.sku, coalesce(a.available, 0) as available, greatest(coalesce(sd.sold, 0), 0) as sold
      from variants v
      join products p on p.id = v.product_id and p.status = 'active'
      left join brands b on b.id = p.brand_id
      left join avail a on a.variant_id = v.id
      left join sold sd on sd.variant_id = v.id
      where v.status = 'active' and coalesce(a.available, 0) <= ${threshold}
      order by coalesce(a.available, 0), greatest(coalesce(sd.sold, 0), 0) desc, name, v.size_sort
      limit 1000`);

    const items: ReorderRow[] = rows.rows.map((r) => {
      const perDay = r.sold / q.days;
      return {
        variantId: r.variant_id,
        productId: r.product_id,
        name: r.name,
        slug: r.slug,
        brand: r.brand,
        size: r.size,
        sku: r.sku,
        available: r.available,
        sold: r.sold,
        perDay: Math.round(perDay * 100) / 100,
        daysLeft: perDay > 0 ? Math.floor(r.available / perDay) : null,
        suggested: suggestQty(r.available, r.sold, q.days, q.cover, threshold),
      };
    });
    // Fastest to run out first: sold-out sizes that sell, then by days left.
    items.sort((a, b) => (a.daysLeft ?? Infinity) - (b.daysLeft ?? Infinity) || b.sold - a.sold);

    if (q.format === 'csv') {
      const lines = [['Product', 'Brand', 'Size', 'SKU', 'Available', `Sold (last ${q.days} days)`, 'Days left', 'Suggested order']];
      for (const r of items) lines.push([r.name, r.brand ?? '', r.size, r.sku, String(r.available), String(r.sold), r.daysLeft === null ? '' : String(r.daysLeft), String(r.suggested)]);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="sport-heaven-reorder-${branch ?? 'all-stores'}.csv"`);
      return res.send('﻿' + lines.map((l) => l.map((v) => cell(v)).join(',')).join('\r\n') + '\r\n');
    }
    res.json({ items, threshold, days: q.days, cover: q.cover, branch: branch ?? null });
  });

  return router;
}
