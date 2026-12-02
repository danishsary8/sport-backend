import { desc, eq, sql } from 'drizzle-orm';
import { Router } from 'express';
import { z } from 'zod';
import type { AppContext } from '../../context.js';
import { storeCreditLedger, users } from '../../db/schema/index.js';
import { AppError } from '../../lib/errors.js';
import { requireRole, requireShopWideStaff } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { creditBalance, lockCredit } from './service.js';

const REASON: Record<string, string> = { rma: 'Return', admin: 'Added by the shop', order_spend: 'Spent', order_restore: 'Given back' };
const MAX_ADJUST = 1_000_000;

async function history(db: AppContext['database']['db'], userId: string) {
  const rows = await db
    .select({ l: storeCreditLedger, orderNumber: sql<string | null>`(select number from orders o where o.id = ${storeCreditLedger.orderId})` })
    .from(storeCreditLedger)
    .where(eq(storeCreditLedger.userId, userId))
    .orderBy(desc(storeCreditLedger.id))
    .limit(50);
  return rows.map(({ l, orderNumber }) => ({
    id: l.id,
    deltaCents: l.deltaCents,
    reason: l.reason,
    label: REASON[l.reason] ?? l.reason,
    note: l.note,
    orderNumber,
    createdAt: l.createdAt.toISOString(),
  }));
}

/** Store credit: the customer's balance and history, and admin adjustments. */
export function creditRouter(ctx: AppContext): Router {
  const router = Router();
  const { db } = ctx.database;

  router.get('/me/credit', ...ctx.member, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ balanceCents: await creditBalance(db, req.user!.id), history: await history(db, req.user!.id) });
  });

  router.get('/admin/customers/:id/credit', ...ctx.member, requireShopWideStaff, validate({ params: z.object({ id: z.string().uuid() }) }), async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const id = String(req.params.id);
    res.json({ balanceCents: await creditBalance(db, id), history: await history(db, id) });
  });

  // Admins only: credit is like money, so staff ask an admin.
  router.post(
    '/admin/customers/:id/credit',
    ...ctx.member,
    requireRole('admin'),
    validate({
      params: z.object({ id: z.string().uuid() }),
      body: z.object({
        deltaCents: z
          .number()
          .int()
          .min(-MAX_ADJUST)
          .max(MAX_ADJUST)
          .refine((n) => n !== 0, 'Enter an amount'),
        note: z.string().trim().min(3, 'Say why').max(200),
      }),
    }),
    async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const id = String(req.params.id);
      const { deltaCents, note } = req.body as { deltaCents: number; note: string };
      const balanceCents = await db.transaction(async (tx) => {
        const [u] = await tx.select({ id: users.id, deletedAt: users.deletedAt }).from(users).where(eq(users.id, id));
        if (!u || u.deletedAt) throw new AppError('not_found', 404, 'Customer not found');
        const balance = await lockCredit(tx, id);
        if (balance + deltaCents < 0) throw new AppError('insufficient_credit', 400, `They only have $${(balance / 100).toFixed(2)} of credit`);
        await tx.insert(storeCreditLedger).values({ userId: id, deltaCents, reason: 'admin', note, actorUserId: req.user!.id });
        return balance + deltaCents;
      });
      ctx.logger.info({ actorId: req.user!.id, customerId: id, deltaCents }, 'Store credit adjusted');
      res.json({ balanceCents });
    },
  );

  return router;
}
