import { sql } from 'drizzle-orm';
import { Router } from 'express';
import { z } from 'zod';
import type { AppContext } from '../../context.js';
import { requireRole } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { DEFAULT_LOW_STOCK_UNITS } from '../../jobs/lowStock.js';
import { assertBranchExists } from './branchAccess.js';
import { exportCsv } from './exportCsv.js';

/**
 * What to reorder: sizes of active products at or under the low-stock line, with how fast they sell
 * (online orders and counter sales over the last N days), days of stock left and a suggested quantity
 * that covers the next `cover` days. Staff tied to a store see their store only.
 */

const query = z.object({
  mode: z.enum(['low', 'forecast']).default('low'),
  branch: z.string().trim().max(40).optional(),
  threshold: z.coerce.number().int().min(0).max(100).optional(),
  days: z.coerce.number().int().min(7).max(180).default(30),
  lead: z.coerce.number().int().min(0).max(90).default(0),
  cover: z.coerce.number().int().min(7).max(180).default(30),
  page: z.coerce.number().int().min(1).max(1000000).default(1),
  pageSize: z.coerce.number().int().min(1).max(1000).default(1000),
  priority: z.enum(['all', 'out', 'soon', 'idle']).default('all'),
  format: z.enum(['json', 'csv']).default('json'),
});

type ReorderRow = {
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
  shortage: number;
  demand: number;
  daysLeft: number | null;
  suggested: number;
};

/** Use exact numeric demand before rounding up. Even idle sizes need one
 * unit above the threshold. The same expression feeds totals and exports. */
export function suggestQty(days: number, cover: number, threshold: number) {
  return sql`greatest(0, greatest(1, ceil(sold::numeric * ${cover} / ${days})) + ${threshold} - available)::float8`;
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

    // Forecast includes fast sellers above the low-stock line. Ignore idle sizes
    // here because the sales history gives us no signal for future demand.
    const forecast = q.mode === 'forecast';
    const metrics = sql`
      with avail as (
        select s.variant_id, greatest(coalesce(sum(s.on_hand - s.reserved), 0), 0)::int as available
        from stock s where true ${inBranch('s.branch_id')} group by s.variant_id
      ), sold as (
        select m.variant_id, coalesce(sum(-m.delta_on_hand), 0)::int as sold
        from stock_movements m
        where m.reason in ('order_commit', 'store_sale', 'order_cancel') and m.created_at <= now() and m.created_at >= now() - make_interval(days => ${q.days}::int) ${inBranch('m.branch_id')}
        group by m.variant_id
      ), sizes as (
        select v.id as "variantId", p.id as "productId", coalesce(p.name_i18n->>'en', p.slug) as name, p.slug, b.name as brand,
          v.size_label as size, v.size_sort, v.sku, coalesce(a.available, 0) as available, greatest(coalesce(sd.sold, 0), 0) as sold
        from variants v
        join products p on p.id = v.product_id and p.status = 'active'
        left join brands b on b.id = p.brand_id
        left join avail a on a.variant_id = v.id
        left join sold sd on sd.variant_id = v.id
        where v.status = 'active' ${forecast ? sql`and sd.sold > 0` : sql`and coalesce(a.available, 0) <= ${threshold}`}
      ), estimates as (
        select *, round(sold::numeric / ${q.days}, 2)::float8 as "perDay",
          floor(available::numeric * ${q.days} / nullif(sold, 0))::float8 as "daysLeft",
          greatest(0, ceil(sold::numeric * ${q.lead} / ${q.days}) - available)::float8 as shortage,
          ceil(sold::numeric * ${q.cover + q.lead} / ${q.days})::float8 as demand,
          ${suggestQty(q.days, q.cover + q.lead, threshold)} as suggested
        from sizes
      ), metrics as (
        select * from estimates ${forecast ? sql`where suggested > 0` : sql``}
      )`;
    // Filter only after calculating demand. A unique tie-breaker keeps pages stable.
    const order = sql`order by "daysLeft" nulls last, sold desc, available, name, size_sort, "variantId"`;
    const columns = sql`"variantId", "productId", name, slug, brand, size, sku, available, sold, "perDay", "daysLeft", demand, shortage, suggested`;
    if (q.format === 'csv') {
      await exportCsv<ReorderRow>(db, res, {
        query: sql`${metrics} select ${columns} from metrics ${order}`,
        filename: `sport-heaven-reorder-${branch ?? 'all-stores'}.csv`,
        header: ['Product', 'Brand', 'Size', 'SKU', 'Available', `Sold (last ${q.days} days)`, 'Days left', ...(forecast ? [`Forecast units (${q.cover + q.lead} days)`] : []), ...(q.lead ? [`Short before delivery (${q.lead} days)`] : []), 'Suggested order'],
        values: (r) => [r.name, r.brand ?? '', r.size, r.sku, String(r.available), String(r.sold), r.daysLeft === null ? '' : String(r.daysLeft), ...(forecast ? [String(r.demand)] : []), ...(q.lead ? [String(r.shortage)] : []), String(r.suggested)],
      });
      return;
    }

    const priorities = {
      all: sql`true`,
      out: sql`available = 0`,
      soon: sql`available > 0 and "daysLeft" <= 7`,
      idle: sql`sold = 0`,
    };
    const selected = priorities[q.priority];
    const result = await db.execute<{
      items: ReorderRow[];
      counts: Record<keyof typeof priorities, number>;
      suggestedUnits: number;
    }>(sql`
      ${metrics}
      select json_build_object(
        'all', count(*),
        'out', count(*) filter (where ${priorities.out}),
        'soon', count(*) filter (where ${priorities.soon}),
        'idle', count(*) filter (where ${priorities.idle})
      ) as counts,
      coalesce(sum(suggested) filter (where ${selected}), 0) as "suggestedUnits",
      array_to_json(array(
        select row_to_json(entry) from (
          select ${columns} from metrics where ${selected} ${order}
          limit ${q.pageSize} offset ${(q.page - 1) * q.pageSize}
        ) entry
      )) as items
      from metrics`);
    const summary = result.rows[0]!;
    res.json({
      ...summary, total: summary.counts[q.priority], page: q.page, pageSize: q.pageSize,
      mode: q.mode, threshold, days: q.days, cover: q.cover, lead: q.lead, branch: branch ?? null,
    });
  });

  return router;
}
