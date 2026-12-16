import { refundSummary } from './refundActivity.js';
import { and, eq, sql } from 'drizzle-orm';
import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import type { AppContext } from '../../context.js';
import { customerNotes, users } from '../../db/schema/index.js';
import { AppError } from '../../lib/errors.js';
import { requireShopWideStaff } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { toUserView } from '../users/view.js';

/**
 * One page per customer for staff and admins: who they are, what they bought, points, returns, addresses,
 * and private staff notes. Guest orders placed with the same verified phone are shown too, marked as guest.
 */

const noteBody = z.strictObject({ body: z.string().trim().min(1, 'Write something').max(1000) });
const notePatch = z.strictObject({ pinned: z.boolean() });
const uuid = z.string().uuid();

export function adminCustomersRouter(ctx: AppContext): Router {
  const router = Router();
  const { db } = ctx.database;
  const staff: RequestHandler[] = [
    (_req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      next();
    },
    ...ctx.member,
    requireShopWideStaff,
  ];
  const idOf = (raw: unknown) => {
    const r = uuid.safeParse(raw);
    if (!r.success) throw new AppError('not_found', 404, 'Customer not found');
    return r.data;
  };
  const findUser = async (id: string) => {
    const [u] = await db.select().from(users).where(eq(users.id, id));
    if (!u || u.deletedAt) throw new AppError('not_found', 404, 'Customer not found');
    return u;
  };

  router.get('/admin/customers/:id', ...staff, async (req, res) => {
    const u = await findUser(idOf(req.params.id));
    const phone = u.phoneE164;
    // The customer's own orders, plus guest orders with their verified phone.
    const mine = phone ? sql`(o.user_id = ${u.id} or (o.user_id is null and o.contact_phone_e164 = ${phone}))` : sql`o.user_id = ${u.id}`;
    const refunds = refundSummary({
      start: sql`'-infinity'::timestamptz`,
      end: sql`'infinity'::timestamptz`,
      orderBranch: sql`and ${mine}`,
    });
    const [stats, orders, loyalty, ledger, returns, addresses, wishlist, notes] = await Promise.all([
      db.execute<{ orders: number; paid_orders: number; spend: string; refunded: string; partial_recorded: string; credit: string; first_at: Date | null; last_at: Date | null }>(sql`
        select totals.*, refunds.partial_recorded, refunds.credit from (
          select count(*)::int as orders,
            count(*) filter (where payment_status = 'paid')::int as paid_orders,
            coalesce(sum(total_cents) filter (where payment_status = 'paid'), 0) as spend,
            coalesce(sum(total_cents) filter (where payment_status = 'refunded'), 0) as refunded,
            min(created_at) as first_at, max(created_at) as last_at
          from orders o where ${mine}
        ) totals cross join (${refunds}) refunds`),
      db.execute<{ number: string; status: string; payment_status: string; payment_method: string; fulfillment: string; total_cents: number; items: number; created_at: Date; guest: boolean }>(sql`
        select o.number, o.status, o.payment_status, o.payment_method, o.fulfillment, o.total_cents, o.created_at,
          (o.user_id is null) as guest,
          (select coalesce(sum(qty), 0)::int from order_items i where i.order_id = o.id) as items
        from orders o where ${mine} order by o.created_at desc limit 50`),
      db.execute<{ points_balance: number; lifetime_spend_cents: number; tier: string }>(sql`
        select points_balance, lifetime_spend_cents, tier from loyalty_accounts where user_id = ${u.id}`),
      db.execute<{ id: number; delta: number; reason: string; note: string | null; order_number: string | null; created_at: Date }>(sql`
        select l.id, l.delta, l.reason, l.note, o.number as order_number, l.created_at
        from loyalty_ledger l left join orders o on o.id = l.order_id
        where l.user_id = ${u.id} order by l.created_at desc limit 20`),
      db.execute<{ number: string; status: string; resolution: string; refund_cents: number; order_number: string; created_at: Date }>(sql`
        select r.number, r.status, r.resolution, r.refund_cents, o.number as order_number, r.created_at
        from rma_requests r join orders o on o.id = r.order_id
        where r.user_id = ${u.id} order by r.created_at desc limit 20`),
      db.execute<{ id: string; label: string; recipient_name: string; phone_e164: string; street: string; landmark: string | null; province: string; is_default: boolean }>(sql`
        select a.id, a.label, a.recipient_name, a.phone_e164, a.street, a.landmark, p.name_en as province, a.is_default
        from addresses a join geo_provinces p on p.code = a.province_code
        where a.user_id = ${u.id} order by a.is_default desc, a.created_at desc`),
      db.execute<{ n: number }>(sql`select count(*)::int as n from wishlist_items where user_id = ${u.id}`),
      db.execute<{ id: string; body: string; pinned: boolean; created_at: Date; author_id: string | null; author: string | null }>(sql`
        select n.id, n.body, n.pinned, n.created_at, n.author_id, coalesce(a.full_name, a.phone_e164, a.email) as author
        from customer_notes n left join users a on a.id = n.author_id
        where n.user_id = ${u.id} order by n.pinned desc, n.created_at desc`),
    ]);
    const s = stats.rows[0]!;
    const spend = Number(s.spend);
    const gross = spend + Number(s.refunded);
    const refunded = Number(s.refunded) + Number(s.partial_recorded);
    const credit = Number(s.credit);
    if (![gross, refunded, credit].every(Number.isSafeInteger)) throw new RangeError('Customer total exceeds safe cents');
    const l = loyalty.rows[0];
    res.json({
      user: toUserView(u),
      stats: {
        orders: s.orders,
        paidOrders: s.paid_orders,
        spendCents: spend,
        grossPaymentCents: gross,
        refundedCents: refunded,
        netPaymentCents: gross - refunded,
        creditIssuedCents: credit,
        averageCents: s.paid_orders ? Math.round(spend / s.paid_orders) : 0,
        firstOrderAt: s.first_at ? new Date(s.first_at).toISOString() : null,
        lastOrderAt: s.last_at ? new Date(s.last_at).toISOString() : null,
        wishlist: wishlist.rows[0]?.n ?? 0,
      },
      loyalty: l ? { points: l.points_balance, lifetimeSpendCents: l.lifetime_spend_cents, tier: l.tier } : { points: 0, lifetimeSpendCents: 0, tier: 'bronze' },
      ledger: ledger.rows.map((r) => ({ id: r.id, delta: r.delta, reason: r.reason, note: r.note, orderNumber: r.order_number, createdAt: new Date(r.created_at).toISOString() })),
      orders: orders.rows.map((o) => ({
        number: o.number,
        status: o.status,
        paymentStatus: o.payment_status,
        paymentMethod: o.payment_method,
        fulfillment: o.fulfillment,
        totalCents: o.total_cents,
        items: o.items,
        guest: o.guest,
        createdAt: new Date(o.created_at).toISOString(),
      })),
      returns: returns.rows.map((r) => ({ number: r.number, status: r.status, resolution: r.resolution, refundCents: r.refund_cents, orderNumber: r.order_number, createdAt: new Date(r.created_at).toISOString() })),
      addresses: addresses.rows.map((a) => ({ id: a.id, label: a.label, recipientName: a.recipient_name, phone: a.phone_e164, street: a.street, landmark: a.landmark, province: a.province, isDefault: a.is_default })),
      notes: notes.rows.map((n) => ({ id: n.id, body: n.body, pinned: n.pinned, authorId: n.author_id, author: n.author, createdAt: new Date(n.created_at).toISOString() })),
    });
  });

  router.post('/admin/customers/:id/notes', ...staff, validate({ body: noteBody }), async (req, res) => {
    const u = await findUser(idOf(req.params.id));
    const { body } = req.body as z.infer<typeof noteBody>;
    const [note] = await db.insert(customerNotes).values({ userId: u.id, authorId: req.user!.id, body }).returning();
    ctx.logger.info({ actorId: req.user!.id, customerId: u.id, noteId: note!.id }, 'Customer note added');
    res.status(201).json({ note });
  });

  router.patch('/admin/customers/:id/notes/:noteId', ...staff, validate({ body: notePatch }), async (req, res) => {
    const userId = idOf(req.params.id);
    const noteId = idOf(req.params.noteId);
    const [note] = await db
      .update(customerNotes)
      .set({ pinned: (req.body as z.infer<typeof notePatch>).pinned })
      .where(and(eq(customerNotes.id, noteId), eq(customerNotes.userId, userId)))
      .returning();
    if (!note) throw new AppError('not_found', 404, 'Note not found');
    res.json({ note });
  });

  // The author may delete their own note; admins may delete any.
  router.delete('/admin/customers/:id/notes/:noteId', ...staff, async (req, res) => {
    const userId = idOf(req.params.id);
    const noteId = idOf(req.params.noteId);
    const [note] = await db.select().from(customerNotes).where(and(eq(customerNotes.id, noteId), eq(customerNotes.userId, userId)));
    if (!note) throw new AppError('not_found', 404, 'Note not found');
    if (req.user!.role !== 'admin' && note.authorId !== req.user!.id) throw new AppError('forbidden', 403, 'Only the author or an admin can delete this note');
    await db.delete(customerNotes).where(eq(customerNotes.id, noteId));
    ctx.logger.info({ actorId: req.user!.id, customerId: userId, noteId }, 'Customer note deleted');
    res.status(204).end();
  });

  return router;
}
