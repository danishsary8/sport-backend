import { and, eq, sql } from 'drizzle-orm';
import type { Exec, Tx } from '../../db/exec.js';
import { storeCreditLedger, users, type OrderRow } from '../../db/schema/index.js';

/** A customer's store credit balance in cents (never below zero). */
export async function creditBalance(db: Exec, userId: string): Promise<number> {
  const r = await db.execute<{ n: number }>(sql`select coalesce(sum(delta_cents), 0)::int as n from store_credit_ledger where user_id = ${userId}`);
  return Math.max(0, r.rows[0]?.n ?? 0);
}

/** Locks the customer so two checkouts (or a checkout and a staff change) can't spend the same credit. */
export async function lockCredit(tx: Tx, userId: string): Promise<number> {
  await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('update');
  return creditBalance(tx, userId);
}

/** How much credit an order may use: all of it, up to the order total. */
export function creditToUse(balanceCents: number, totalCents: number): number {
  return Math.max(0, Math.min(balanceCents, totalCents));
}

/**
 * Gives back the credit an order spent, when it is cancelled or expires. Safe to call twice: a unique index allows
 * one "order_restore" row per order.
 */
export async function restoreOrderCredit(tx: Tx, order: Pick<OrderRow, 'id' | 'number' | 'userId' | 'creditCents'>, why: string): Promise<void> {
  if (!order.userId || order.creditCents <= 0) return;
  const [done] = await tx
    .select({ id: storeCreditLedger.id })
    .from(storeCreditLedger)
    .where(and(eq(storeCreditLedger.orderId, order.id), eq(storeCreditLedger.reason, 'order_restore')));
  if (done) return;
  await tx.insert(storeCreditLedger).values({ userId: order.userId, deltaCents: order.creditCents, reason: 'order_restore', orderId: order.id, note: `Order ${order.number} ${why}` });
}

/**
 * A late payment revived an expired order: the credit given back at expiry is spent on it again (the customer paid
 * only the reduced total). If they spent that credit meanwhile, the balance may dip below zero until topped up.
 */
export async function retakeOrderCredit(tx: Tx, order: Pick<OrderRow, 'id' | 'creditCents'>): Promise<void> {
  if (order.creditCents <= 0) return;
  await tx.delete(storeCreditLedger).where(and(eq(storeCreditLedger.orderId, order.id), eq(storeCreditLedger.reason, 'order_restore')));
}
