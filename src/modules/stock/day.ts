import { and, asc, eq, gte, lt, sql } from 'drizzle-orm';
import type { CloseInput, Closure, SaleInput } from '../../contracts/counter.js';
import type { Db } from '../../db/client.js';
import type { Tx } from '../../db/exec.js';
import { branchCloses, counterSales } from '../../db/schema/index.js';
import { AppError } from '../../lib/errors.js';

// Use the database clock AFTER acquiring the branch lock, even across midnight.
async function lockDay(tx: Tx, branchId: string, requested?: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(71, hashtext(${branchId}))`);
  const clock = await tx.execute<{ instant: string }>(sql`select clock_timestamp() as instant`);
  const instant = new Date(clock.rows[0]!.instant);
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Phnom_Penh' }).format(instant);
  const date = requested ?? today;
  if (date > today) throw new AppError('future_day', 400, 'Choose today or an earlier date.');
  const [row] = await tx.select().from(branchCloses)
    .where(and(eq(branchCloses.branchId, branchId), eq(branchCloses.day, date)));
  return { date, instant, closed: row?.closure ?? null };
}

function alreadyClosed(): never {
  throw new AppError('day_closed', 409, 'This branch day is already closed.');
}

export async function snapshotSale(tx: Tx, input: SaleInput) {
  const { instant, closed } = await lockDay(tx, input.branchId);
  if (closed) alreadyClosed();
  const rows = await tx.execute<{ id: string; sku: string; name: string; size: string; price: number }>(sql`
    select v.id, v.sku, coalesce(p.name_i18n->>'en', p.slug) as name, v.size_label as size, v.price_cents as price
    from variants v join products p on p.id = v.product_id
    where v.id in (${sql.join(input.lines.map(l => sql`${l.variantId}::uuid`), sql`, `)})`);
  const items = input.lines.map(({ variantId, qty, expectedPriceCents }) => {
    const row = rows.rows.find(r => r.id === variantId.toLowerCase());
    if (!row) throw new AppError('not_found', 404, 'Unknown product variant', { variantId });
    if (expectedPriceCents !== undefined && expectedPriceCents !== row.price) {
      throw new AppError('price_changed', 409, 'Price changed. Clear the sale and add the item again at the current price.');
    }
    return { sku: row.sku, name: row.name, size: row.size, qty, unitCents: row.price };
  });
  const totalCents = items.reduce((sum, item) => sum + item.qty * item.unitCents, 0);
  return { at: instant.toISOString(), tender: input.tender ?? null, totalCents, items };
}

export function branchDay(db: Db, branchId: string, requested?: string, close?: CloseInput) {
  return db.transaction(async tx => {
    const { instant, date, closed } = await lockDay(tx, branchId, requested);
    const rows = await tx.select({ result: counterSales.result }).from(counterSales)
      .where(and(eq(counterSales.branchId, branchId),
        gte(counterSales.createdAt, sql`${date}::date::timestamp at time zone 'Asia/Phnom_Penh'`),
        lt(counterSales.createdAt, sql`(${date}::date + 1)::timestamp at time zone 'Asia/Phnom_Penh'`)))
      .orderBy(asc(counterSales.createdAt), asc(counterSales.saleId));
    const sales = rows.map(({ result }) => ({ saleId: result.saleId, receipt: result.receipt }));
    const sum = (method: 'cash' | 'qr') => sales.reduce((n, s) => n + (s.receipt?.tender === method ? s.receipt.totalCents : 0), 0);
    const cashCents = sum('cash');
    const qrCents = sum('qr');
    const summary = { branchId, date, sales, cashCents, qrCents, closed };
    if (!close) return summary;
    if (closed) alreadyClosed();
    if (close.saleCount !== sales.length) throw new AppError('day_changed', 409, 'Sales changed. Refresh and reconcile again.');
    const cashDifference = close.countedCash - cashCents;
    const qrDifference = close.countedQr - qrCents;
    if ((cashDifference || qrDifference || sales.some(s => !s.receipt?.tender)) && !close.note) {
      throw new AppError('note_required', 400, 'Explain differences or incomplete receipts before closing.');
    }
    const closure: Closure = {
      at: instant.toISOString(), actorId: close.actorId, note: close.note ?? '',
      countedCash: close.countedCash, countedQr: close.countedQr, cashDifference, qrDifference,
    };
    await tx.insert(branchCloses).values({ branchId, day: date, closure });
    return { ...summary, closed: closure };
  });
}
