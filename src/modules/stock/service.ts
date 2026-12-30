import type { SaleInput, SaleResult } from '../../contracts/counter.js';
import { snapshotSale } from './day.js';
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { counterSales, stock, stockMovements, variants, type StockRow } from '../../db/schema/index.js';
import { AppError } from '../../lib/errors.js';
import { lockStock } from './locking.js';

export type StockReason =
  | 'import'
  | 'admin_adjust'
  | 'store_sale'
  | 'transfer_out'
  | 'transfer_in'
  | 'order_reserve'
  | 'order_release'
  | 'order_commit'
  | 'rma_restock'
  | 'exchange_reserve'
  | 'exchange_commit'
  | 'exchange_release'
  | 'order_cancel'
  | 'restock';

export type { Tx } from '../../db/exec.js';
import type { Tx } from '../../db/exec.js';

export interface Movement {
  variantId: string;
  branchId: string;
  deltaOnHand: number;
  deltaReserved?: number;
  reason: StockReason;
  refId?: string;
  note?: string;
  actorUserId?: string | null;
}

/**
 * The only way stock changes. Locks the (variant, branch) row, checks the invariants
 * (on_hand ≥ 0, reserved ≥ 0, reserved ≤ on_hand), applies the change and writes the audit row,
 * all inside the caller's transaction.
 */
async function assertVariantExists(tx: Tx, variantId: string): Promise<void> {
  const [row] = await tx.select({ id: variants.id }).from(variants).where(eq(variants.id, variantId));
  if (!row) throw new AppError('not_found', 404, 'Unknown product variant', { variantId });
}

export async function applyMovement(tx: Tx, m: Movement): Promise<StockRow> {
  await assertVariantExists(tx, m.variantId);
  await tx.insert(stock).values({ variantId: m.variantId, branchId: m.branchId }).onConflictDoNothing();
  const [current] = await tx
    .select()
    .from(stock)
    .where(and(eq(stock.variantId, m.variantId), eq(stock.branchId, m.branchId)))
    .for('update');
  if (!current) throw new AppError('not_found', 404, 'Unknown variant or branch');

  const deltaReserved = m.deltaReserved ?? 0;
  const onHand = current.onHand + m.deltaOnHand;
  const reserved = current.reserved + deltaReserved;
  if (onHand < 0) {
    throw new AppError('insufficient_stock', 409, `Only ${current.onHand} on hand`, {
      variantId: m.variantId,
      branchId: m.branchId,
      available: current.onHand,
    });
  }
  if (reserved < 0) throw new Error(`Reservation would go negative for ${m.variantId}@${m.branchId}`);
  if (reserved > onHand) {
    throw new AppError('held_for_online_order', 409, `${current.reserved} unit(s) are held for online orders`, {
      variantId: m.variantId,
      branchId: m.branchId,
      reserved: current.reserved,
    });
  }

  const [updated] = await tx
    .update(stock)
    .set({
      onHand,
      reserved,
      updatedAt: sql`now()`,
      ...(m.reason === 'admin_adjust' ? { needsCount: false } : {}),
    })
    .where(and(eq(stock.variantId, m.variantId), eq(stock.branchId, m.branchId)))
    .returning();
  await tx.insert(stockMovements).values({
    variantId: m.variantId,
    branchId: m.branchId,
    deltaOnHand: m.deltaOnHand,
    deltaReserved,
    reason: m.reason,
    refId: m.refId ?? null,
    note: m.note ?? null,
    actorUserId: m.actorUserId ?? null,
  });
  return updated!;
}

/** A counter sale: every line succeeds or none do. */
export async function recordSale(
  db: Db,
  input: SaleInput,
): Promise<SaleResult> {
  const saleId = `SALE-${randomUUID().toUpperCase()}`;
  const lines = input.lines;
  try {
    return await saleTransaction(db, input, lines, saleId);
  } catch (error) {
    if (error instanceof AppError && error.code === 'held_for_online_order') {
      const d = error.details as { variantId: string; branchId: string; reserved: number };
      const orders = await holders(db, d.variantId, d.branchId);
      throw new AppError(error.code, error.status, `${error.message}${orders.length ? `: ${orders.join(', ')}` : ''}`, { ...d, orders });
    }
    throw error;
  }
}

/** Unpaid online orders (and size-exchange returns) holding units of a variant at a branch, newest first. */
async function holders(db: Db, variantId: string, branchId: string): Promise<string[]> {
  const r = await db.execute<{ ref: string }>(sql`
    (select o.number as ref, o.created_at as at from orders o
      join order_items i on i.order_id = o.id
      join order_item_allocations a on a.order_item_id = i.id
      where i.variant_id = ${variantId} and a.branch_id = ${branchId} and o.payment_status = 'unpaid'
        and o.status in ('pending_payment', 'awaiting_pickup_payment', 'ready_for_pickup'))
    union all
    (select r.number as ref, r.created_at as at from rma_requests r join rma_items ri on ri.rma_id = r.id
      where ri.exchange_variant_id = ${variantId} and ri.exchange_branch_id = ${branchId} and r.status = 'requested')
    order by at desc limit 5`);
  return [...new Set(r.rows.map((x) => x.ref))];
}

async function saleTransaction(
  db: Db,
  input: SaleInput,
  lines: SaleInput['lines'],
  saleId: string,
): Promise<SaleResult> {
  return db.transaction(async (tx) => {
    const key = input.idempotencyKey?.toLowerCase() ?? randomUUID();
    const branchId = input.branchId;
    // Keep the original fingerprint for clients retrying pre-receipt requests.
    const fingerprint = JSON.stringify([
      input.note ?? null,
      lines.map(({ variantId, qty, expectedPriceCents }) => expectedPriceCents === undefined ? [variantId, qty] : [variantId, qty, expectedPriceCents]),
      ...(input.tender ? [input.tender] : []),
    ]);
    // Serialize only competing submissions. A rollback releases the key without consuming it.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
    const [saved] = await tx.select().from(counterSales)
      .where(and(eq(counterSales.branchId, branchId), eq(counterSales.key, key)));
    if (saved) {
      if (saved.actorUserId !== (input.actorUserId ?? null) || saved.fingerprint !== fingerprint) {
        throw new AppError('sale_key_conflict', 409, 'This key already belongs to a different sale.');
      }
      return saved.result;
    }
    const receipt = await snapshotSale(tx, input);
    // Lock every row first, in the shared (variant, branch) order, so sales and orders can't deadlock.
    await lockStock(tx, lines.map((l) => ({ variantId: l.variantId, branchId: input.branchId })));
    const result: { variantId: string; onHand: number }[] = [];
    for (const line of lines) {
      const row = await applyMovement(tx, {
        variantId: line.variantId,
        branchId: input.branchId,
        deltaOnHand: -line.qty,
        reason: 'store_sale',
        refId: saleId,
        note: input.note,
        actorUserId: input.actorUserId,
      });
      result.push({ variantId: line.variantId, onHand: row.onHand });
    }
    const response = { saleId, lines: result, receipt };
    await tx.insert(counterSales).values({ saleId, branchId, key, actorUserId: input.actorUserId, fingerprint, createdAt: new Date(receipt.at), result: response });
    return response;
  });
}

export async function adjustStock(
  db: Db,
  input: { variantId: string; branchId: string; delta: number; note: string; actorUserId?: string | null },
): Promise<StockRow> {
  return db.transaction((tx) =>
    applyMovement(tx, {
      variantId: input.variantId,
      branchId: input.branchId,
      deltaOnHand: input.delta,
      reason: 'admin_adjust',
      note: input.note,
      actorUserId: input.actorUserId,
    }),
  );
}

/**
 * A shelf count: the number on the shelf replaces what the system thinks is there. The difference is written
 * as one admin adjustment (none when the count matches), and the row's "needs count" flag is cleared either way.
 */
export async function countStock(
  db: Db,
  input: { variantId: string; branchId: string; count: number; note?: string; actorUserId?: string | null },
): Promise<{ stock: StockRow; delta: number }> {
  return db.transaction(async (tx) => {
    await assertVariantExists(tx, input.variantId);
    await tx.insert(stock).values({ variantId: input.variantId, branchId: input.branchId }).onConflictDoNothing();
    const [current] = await tx
      .select()
      .from(stock)
      .where(and(eq(stock.variantId, input.variantId), eq(stock.branchId, input.branchId)))
      .for('update');
    const delta = input.count - current!.onHand;
    if (delta === 0) {
      const [row] = await tx
        .update(stock)
        .set({ needsCount: false, updatedAt: sql`now()` })
        .where(and(eq(stock.variantId, input.variantId), eq(stock.branchId, input.branchId)))
        .returning();
      return { stock: row!, delta };
    }
    const row = await applyMovement(tx, {
      variantId: input.variantId,
      branchId: input.branchId,
      deltaOnHand: delta,
      reason: 'admin_adjust',
      note: input.note?.trim() || 'Counted',
      actorUserId: input.actorUserId,
    });
    return { stock: row, delta };
  });
}

/**
 * A delivery: adds units to many sizes at one branch in one go. Every line is applied or none is, and each
 * gets a "restock" movement sharing one reference, so the delivery reads as one event in the history.
 */
export async function restockStock(
  db: Db,
  input: { branchId: string; lines: { variantId: string; qty: number }[]; note?: string; actorUserId?: string | null },
): Promise<{ refId: string; sizes: number; units: number }> {
  const refId = `RESTOCK-${randomUUID().toUpperCase()}`;
  const byVariant = new Map<string, number>();
  for (const l of input.lines) byVariant.set(l.variantId, (byVariant.get(l.variantId) ?? 0) + l.qty);
  await db.transaction(async (tx) => {
    for (const variantId of byVariant.keys()) await assertVariantExists(tx, variantId);
    await lockStock(tx, [...byVariant.keys()].map((variantId) => ({ variantId, branchId: input.branchId })));
    for (const [variantId, qty] of byVariant) {
      await applyMovement(tx, {
        variantId,
        branchId: input.branchId,
        deltaOnHand: qty,
        reason: 'restock',
        refId,
        note: input.note?.trim() || undefined,
        actorUserId: input.actorUserId,
      });
    }
  });
  return { refId, sizes: byVariant.size, units: [...byVariant.values()].reduce((n, q) => n + q, 0) };
}

export async function transferStock(
  db: Db,
  input: { variantId: string; from: string; to: string; qty: number; actorUserId?: string | null },
): Promise<{ refId: string }> {
  const refId = `XFER-${randomUUID().toUpperCase()}`;
  await db.transaction(async (tx) => {
    await assertVariantExists(tx, input.variantId);
    // Lock both rows in the shared order, then apply out before in.
    await lockStock(tx, [input.from, input.to].map((branchId) => ({ variantId: input.variantId, branchId })));
    const common = { variantId: input.variantId, refId, actorUserId: input.actorUserId };
    await applyMovement(tx, { ...common, branchId: input.from, deltaOnHand: -input.qty, reason: 'transfer_out' });
    await applyMovement(tx, { ...common, branchId: input.to, deltaOnHand: input.qty, reason: 'transfer_in' });
  });
  return { refId };
}
