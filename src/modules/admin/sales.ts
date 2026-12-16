import { sql } from 'drizzle-orm';

export function cents(value: number) {
  if (!Number.isSafeInteger(value)) throw new RangeError('Report total exceeds safe cents');
  return value;
}

const lines = sql`orders o join order_items oi on oi.order_id = o.id join variants v on v.id = oi.variant_id join products p on p.id = v.product_id`;
// Round cumulative boundaries before filtering by store. Adjacent shares
// telescope to the line total, even when a discount leaves an odd cent.
export const allocated = sql`${lines}
  join lateral (
    select branch_id, qty,
      round(oi.line_total_cents::numeric * running / oi.qty)
      - round(oi.line_total_cents::numeric * (running - qty) / oi.qty) as cents
    from (
      select branch_id, qty, sum(qty) over (order by branch_id) as running
      from order_item_allocations where order_item_id = oi.id
    ) shares
  ) a on true`;

export function salesItems(branch?: string | null) {
  const itemBranch = branch ? sql`and a.branch_id = ${branch}` : sql``;
  // All-store merchandise already has exact totals. Skip per-line windows.
  const items = branch ? allocated : sql`${lines} cross join lateral (select oi.qty, oi.line_total_cents as cents) a`;
  return { items, itemBranch };
}
