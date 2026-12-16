import { sql, type SQL } from 'drizzle-orm';
import type { Db } from '../../db/client.js';

/**
 * Approval, cash and credit use their own posting dates. Pending is the still-open
 * portion of obligations raised in the selected period. An order-level decision
 * closes all outstanding flags up to that event, including simultaneous returns.
 */
export async function refundActivity(db: Db, { start, end, orderBranch }: { start: SQL; end: SQL; orderBranch: SQL }) {
  const result = await db.execute<{
    approvals: number; approved: string; pending: string; recorded: string; credit: string; unmatched: number;
  }>(refundSummary({ start, end, orderBranch }));
  const row = result.rows[0]!;
  return {
    approvedReturns: row.approvals, approvedCents: Number(row.approved),
    pendingCents: Number(row.pending), recordedCents: Number(row.recorded),
    creditCents: Number(row.credit), unmatchedReturns: row.unmatched,
  };
}

// Customer totals already include fully refunded orders by status. Keep the
// recorded return portion separate so those orders are never counted twice.
export function refundSummary({ start, end, orderBranch }: { start: SQL; end: SQL; orderBranch: SQL }) {
  return sql`
    with recorded_orders as (
      select distinct e.order_id from order_events e join orders o on o.id = e.order_id
      where e.kind = 'payment' and e.created_at >= ${start} and e.created_at < ${end}
        and (e.note = 'Refunded' or starts_with(e.note, 'Refunded: ')) ${orderBranch}
    ), approvals as (
      select r.order_id, r.number, r.refund_cents, coalesce(r.decided_at, r.created_at) as posted,
        case when r.resolution = 'refund' then greatest(0, r.refund_cents - coalesce(c.delta_cents, 0)) else 0 end as money,
        o.needs_refund
      from rma_requests r join orders o on o.id = r.order_id
      left join store_credit_ledger c on c.rma_id = r.id and c.reason = 'rma'
      where r.status = 'approved' and r.refund_cents > 0 and coalesce(r.decided_at, r.created_at) < ${end}
        and (coalesce(r.decided_at, r.created_at) >= ${start} or r.order_id in (select order_id from recorded_orders))
        ${orderBranch}
    ), obligations as (
      -- A return's flag and decision timestamp are written in the same transaction.
      select a.order_id, a.money, a.posted, a.needs_refund, flag.id, true as partial
      from approvals a left join lateral (
        select e.id from order_events e where e.order_id = a.order_id and e.kind = 'flag'
          and e.created_at = a.posted and starts_with(e.note, 'Needs refund: return ' || a.number || ' approved (')
        order by e.id limit 1
      ) flag on true where a.money > 0
      union all
      -- Only full cancellations and late payments have a known whole-order amount.
      select o.id, o.total_cents, flag.created_at, o.needs_refund, flag.id, false as partial
      from orders o join lateral (
        select e.id, e.created_at from order_events e
        where e.order_id = o.id and e.kind = 'flag' and (
          e.note = 'Needs refund: paid order cancelled'
          or e.note in ('Needs refund: paid after the order expired; the items are no longer in stock',
                        'Needs refund: paid while the order was cancelled'))
        order by e.id limit 1
      ) flag on true
      where o.status in ('cancelled', 'expired') and o.payment_status in ('paid', 'refunded')
        and o.total_cents > 0 and flag.created_at < ${end}
        and (flag.created_at >= ${start} or o.id in (select order_id from recorded_orders))
        ${orderBranch}
    ), reconciled as (
      select b.*, decision.kind, decision.created_at as closed
      from obligations b left join lateral (
        select e.kind, e.created_at from order_events e
        where e.order_id = b.order_id and e.id > b.id and
          ((e.kind = 'payment' and (e.note = 'Refunded' or starts_with(e.note, 'Refunded: ')))
            or (e.kind = 'flag' and starts_with(e.note, 'Refund flag cleared: ')))
        order by e.id limit 1
      ) decision on true
    )
    select
      (select count(*)::int from approvals where posted >= ${start}) as approvals,
      (select coalesce(sum(refund_cents), 0) from approvals where posted >= ${start}) as approved,
      coalesce(sum(money) filter (where posted >= ${start} and id is not null and needs_refund and kind is null), 0) as pending,
      coalesce(sum(money) filter (where kind = 'payment' and closed >= ${start} and closed < ${end}), 0) as recorded,
      coalesce(sum(money) filter (where partial and kind = 'payment' and closed >= ${start} and closed < ${end}), 0) as partial_recorded,
      count(*) filter (where posted >= ${start} and (id is null or (kind is null and not needs_refund)))::int as unmatched,
      (select coalesce(sum(c.delta_cents), 0) from store_credit_ledger c
        left join rma_requests r on r.id = c.rma_id
        join orders o on o.id = coalesce(c.order_id, r.order_id)
        where c.reason in ('rma', 'order_restore') and c.delta_cents > 0
          and c.created_at >= ${start} and c.created_at < ${end} ${orderBranch}) as credit
    from reconciled`;
}
