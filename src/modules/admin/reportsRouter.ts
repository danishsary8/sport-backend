import { refundActivity } from './refundActivity.js';
import { sql } from 'drizzle-orm';
import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { calendarDay } from '../../lib/dates.js';
import type { AppContext } from '../../context.js';
import { AppError } from '../../lib/errors.js';
import { requireRole } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { cell } from './productsCsv.js';

/**
 * Sales reports for admins over any date range (Phnom Penh days, inclusive): totals, a daily series, and
 * takings by store, payment method, category and brand, best sellers, plus CSV downloads.
 * "Sold" = paid and not cancelled or expired, counted on the day it was paid.
 */

const day = calendarDay;
const rangeQuery = z
  .object({ from: day, to: day, branch: z.string().trim().max(40).optional() })
  .refine((q) => q.from <= q.to, { message: 'The start must be on or before the end', path: ['from'] })
  .refine((q) => (Date.parse(q.to) - Date.parse(q.from)) / 86_400_000 <= 366, { message: 'Pick at most one year', path: ['to'] });
const csvQuery = z.intersection(rangeQuery, z.object({ type: z.enum(['orders', 'products']).default('orders') }));
type Range = z.infer<typeof rangeQuery>;

function cents(value: number) {
  if (!Number.isSafeInteger(value)) throw new RangeError('Report total exceeds safe cents');
  return value;
}

const dollars = (cents: number) => (cents / 100).toFixed(2);

export function adminReportsRouter(ctx: AppContext): Router {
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

  const lines = sql`orders o join order_items oi on oi.order_id = o.id join variants v on v.id = oi.variant_id join products p on p.id = v.product_id`;
  // Round cumulative boundaries before filtering by store. Adjacent shares
  // telescope to the line total, even when a discount leaves an odd cent.
  const allocated = sql`${lines}
    join lateral (
      select branch_id, qty,
        round(oi.line_total_cents::numeric * running / oi.qty)
        - round(oi.line_total_cents::numeric * (running - qty) / oi.qty) as cents
      from (
        select branch_id, qty, sum(qty) over (order by branch_id) as running
        from order_item_allocations where order_item_id = oi.id
      ) shares
    ) a on true`;

  const filters = ({ from, to, branch }: Range) => {
    const start = sql`(${from}::date::timestamp at time zone 'Asia/Phnom_Penh')`;
    const end = sql`((${to}::date + 1)::timestamp at time zone 'Asia/Phnom_Penh')`;
    const orderBranch = branch
      ? sql`and (exists (select 1 from order_item_allocations a join order_items i on i.id = a.order_item_id where i.order_id = o.id and a.branch_id = ${branch}) or o.pickup_branch_id = ${branch})`
      : sql``;
    const itemBranch = branch ? sql`and a.branch_id = ${branch}` : sql``;
    const paid = sql`o.payment_status = 'paid' and o.status not in ('cancelled', 'expired')`;
    const sold = sql`${paid} and o.paid_at >= ${start} and o.paid_at < ${end}`;
    // All-store merchandise already has exact totals. Skip per-line windows.
    const items = branch ? allocated : sql`${lines} cross join lateral (select oi.qty, oi.line_total_cents as cents) a`;
    return { items, paid, sold: sql`${sold} ${orderBranch}`, soldItems: sql`${sold} ${itemBranch}`, orderBranch, start, end, from, to };
  };

  router.get('/admin/reports/sales', ...admin, validate({ query: rangeQuery }), async (req, res) => {
    const f = filters(req.query as unknown as Range);
    const [totals, refunds, series, byBranch, byMethod, byCategory, byBrand, top] = await Promise.all([
      db.execute<{ orders: number; revenue: number; merchandise: number; discount: number; shipping: number; units: number; customers: number;
        previous: number; retained: number; repeat_buyers: number; repeat_revenue: number;
        credit: number; returns: number;
      }>(sql`
        with sales as (
          select o.id, o.total_cents, o.merchandise_cents, o.discount_cents, o.shipping_cents, o.credit_cents,
            coalesce(o.user_id::text, o.contact_phone_e164) as buyer
          from orders o where ${f.sold}
        ), buyers as (
          select buyer, count(*) as purchases, sum(total_cents) as spent
          from sales where buyer is not null group by buyer
        ), prior as (
          select distinct coalesce(o.user_id::text, o.contact_phone_e164) as buyer
          from orders o where ${f.paid} ${f.orderBranch}
            and o.paid_at >= ${f.start} - (${f.end} - ${f.start}) and o.paid_at < ${f.start}
        )
        select count(*)::int as orders, coalesce(sum(o.total_cents), 0)::float8 as revenue, coalesce(sum(o.merchandise_cents), 0)::float8 as merchandise,
          coalesce(sum(o.discount_cents), 0)::float8 as discount, coalesce(sum(o.shipping_cents), 0)::float8 as shipping,
          coalesce(sum((select sum(qty) from order_items i where i.order_id = o.id)), 0)::int as units,
          (select count(*)::int from buyers) as customers,
          (select count(buyer)::int from prior) as previous,
          (select count(*)::int from prior join buyers using (buyer)) as retained,
          (select count(*)::int from buyers where purchases > 1) as repeat_buyers,
          (select coalesce(sum(spent), 0)::float8 from buyers where purchases > 1) as repeat_revenue,
          coalesce(sum(o.credit_cents), 0)::float8 as credit,
          (select coalesce(sum(r.refund_cents), 0)::float8 from rma_requests r join sales s on s.id = r.order_id
            where r.status = 'approved' and r.refund_cents > 0) as returns
        from sales o`),
      refundActivity(db, f),
      db.execute<{ date: string; orders: number; revenue: number }>(sql`
        with daily as (
          select (o.paid_at at time zone 'Asia/Phnom_Penh')::date as day,
            count(*)::int as orders, sum(o.total_cents)::float8 as revenue
          from orders o where ${f.sold} group by 1
        )
        select to_char(d, 'YYYY-MM-DD') as date, coalesce(orders, 0) as orders, coalesce(revenue, 0) as revenue
        from generate_series(${f.from}::date::timestamp, ${f.to}::date::timestamp, interval '1 day') d
        left join daily on day = d::date order by d`),
      // Each line's takings are split across the stores that supplied it, by quantity.
      db.execute<{ branch_id: string; name: string; units: number; revenue: number }>(sql`
        select a.branch_id, coalesce(b.short_name, a.branch_id) as name, sum(a.qty)::int as units,
          sum(a.cents)::float8 as revenue
        from ${allocated} left join branches b on b.id = a.branch_id
        where ${f.soldItems} group by a.branch_id, b.short_name order by revenue desc`),
      db.execute<{ method: string; orders: number; revenue: number }>(sql`
        select o.payment_method as method, count(*)::int as orders, sum(o.total_cents)::float8 as revenue
        from orders o where ${f.sold} group by 1 order by revenue desc`),
      db.execute<{ slug: string; name: string; units: number; revenue: number }>(sql`
        select c.slug, c.name_i18n->>'en' as name, sum(a.qty)::int as units, sum(a.cents)::float8 as revenue
        from ${f.items} join categories c on c.id = p.category_id where ${f.soldItems}
        group by c.slug, c.name_i18n order by revenue desc`),
      db.execute<{ slug: string; name: string; units: number; revenue: number }>(sql`
        select b.slug, b.name, sum(a.qty)::int as units, sum(a.cents)::float8 as revenue
        from ${f.items} join brands b on b.id = p.brand_id where ${f.soldItems}
        group by b.slug, b.name order by revenue desc`),
      db.execute<{ product_id: string; slug: string; name: string; units: number; revenue: number }>(sql`
        select p.id as product_id, p.slug, p.name_i18n->>'en' as name, sum(a.qty)::int as units, sum(a.cents)::float8 as revenue
        from ${f.items} where ${f.soldItems}
        group by p.id order by revenue desc, units desc limit 20`),
    ]);
    const t = totals.rows[0]!;
    res.json({
      from: f.from,
      to: f.to,
      refundActivity: refunds,
      purchasing: {
        previousCustomers: t.previous,
        retainedCustomers: t.retained,
        repeatCustomers: t.repeat_buyers,
        repeatRevenueCents: cents(t.repeat_revenue),
      },
      // Attribute returns to the original sale, regardless of approval date.
      adjustments: { creditSpentCents: cents(t.credit), approvedReturnsCents: cents(t.returns) },
      totals: {
        orders: t.orders,
        revenueCents: cents(t.revenue),
        merchandiseCents: cents(t.merchandise),
        discountCents: cents(t.discount),
        shippingCents: cents(t.shipping),
        units: t.units,
        customers: t.customers,
        averageOrderCents: t.orders ? Math.round(t.revenue / t.orders) : 0,
        // Preserve the legacy approval totals for older dashboards.
        refunds: refunds.approvedReturns,
        refundedCents: refunds.approvedCents,
      },
      days: series.rows.map((r) => ({ date: r.date, orders: r.orders, revenueCents: cents(r.revenue) })),
      byBranch: byBranch.rows.map((r) => ({ id: r.branch_id, name: r.name, units: r.units, revenueCents: cents(r.revenue) })),
      byPaymentMethod: byMethod.rows.map((r) => ({ method: r.method, orders: r.orders, revenueCents: cents(r.revenue) })),
      byCategory: byCategory.rows.map((r) => ({ slug: r.slug, name: r.name, units: r.units, revenueCents: cents(r.revenue) })),
      byBrand: byBrand.rows.map((r) => ({ slug: r.slug, name: r.name, units: r.units, revenueCents: cents(r.revenue) })),
      topProducts: top.rows.map((r) => ({ productId: r.product_id, slug: r.slug, name: r.name, units: r.units, revenueCents: cents(r.revenue) })),
    });
  });

  router.get('/admin/reports/sales.csv', ...admin, validate({ query: csvQuery }), async (req, res) => {
    const q = req.query as unknown as z.infer<typeof csvQuery>;
    const f = filters(q);
    let lines: string[][];
    if (q.type === 'products') {
      const rows = await db.execute<{ slug: string; name: string; brand: string | null; category: string | null; size: string; sku: string; units: number; revenue: number }>(sql`
        select p.slug, p.name_i18n->>'en' as name, b.name as brand, c.slug as category, v.size_label as size, v.sku,
          sum(a.qty)::int as units, sum(a.cents)::float8 as revenue
        from ${f.items}
          left join brands b on b.id = p.brand_id left join categories c on c.id = p.category_id
        where ${f.soldItems} group by p.slug, p.name_i18n, b.name, c.slug, v.size_label, v.sku, v.size_sort
        order by revenue desc, p.slug, v.size_sort`);
      lines = [['Product', 'Web address', 'Brand', 'Category', 'Size', 'SKU', 'Units', 'Revenue (USD)']];
      for (const r of rows.rows) lines.push([r.name, r.slug, r.brand ?? '', r.category ?? '', r.size, r.sku, String(r.units), dollars(cents(r.revenue))]);
    } else {
      const rows = await db.execute<{ number: string; paid: string; status: string; fulfillment: string; branch: string | null; method: string; units: number; merchandise: number; discount: number; shipping: number; credit: number; total: number; promo: string | null; name: string; phone: string }>(sql`
        select o.number, to_char(o.paid_at at time zone 'Asia/Phnom_Penh', 'YYYY-MM-DD HH24:MI') as paid, o.status, o.fulfillment,
          o.pickup_branch_id as branch, o.payment_method as method,
          (select coalesce(sum(qty), 0)::int from order_items i where i.order_id = o.id) as units,
          o.merchandise_cents as merchandise, o.discount_cents as discount, o.shipping_cents as shipping, o.credit_cents as credit, o.total_cents as total,
          o.promo_code as promo, o.contact_name as name, o.contact_phone_e164 as phone
        from orders o where ${f.sold} order by o.paid_at`);
      lines = [['Order', 'Paid (Phnom Penh)', 'Status', 'Fulfilment', 'Pickup store', 'Payment', 'Units', 'Merchandise (USD)', 'Discount (USD)', 'Delivery (USD)', 'Store credit (USD)', 'Total (USD)', 'Promo code', 'Customer', 'Phone']];
      for (const r of rows.rows) {
        lines.push([r.number, r.paid, r.status, r.fulfillment, r.branch ?? '', r.method, String(r.units), dollars(r.merchandise), dollars(r.discount), dollars(r.shipping), dollars(r.credit), dollars(r.total), r.promo ?? '', r.name, r.phone]);
      }
    }
    if (lines.length > 50_001) throw new AppError('too_large', 413, 'Pick a shorter date range');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="sport-heaven-${q.type}-${q.from}-to-${q.to}.csv"`);
    // A byte-order mark so Excel opens Khmer names correctly.
    res.send('﻿' + lines.map((l) => l.map((v) => cell(v)).join(',')).join('\r\n') + '\r\n');
  });

  return router;
}
