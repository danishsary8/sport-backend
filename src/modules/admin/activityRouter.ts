import { sql } from 'drizzle-orm';
import { Router } from 'express';
import { z } from 'zod';
import { calendarDay } from '../../lib/dates.js';
import type { AppContext } from '../../context.js';
import { requireRole } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';

const day = calendarDay;
const query = z.object({
  actor: z.string().uuid().optional(),
  area: z.string().regex(/^[a-z-]{1,40}$/).optional(),
  failed: z.enum(['true', 'false']).optional(),
  from: day.optional(),
  to: day.optional(),
  page: z.coerce.number().int().min(1).max(1000).default(1),
  pageSize: z.coerce.number().int().min(10).max(100).default(50),
});

/** The admin activity log (who changed what), newest first, for admins. */
export function adminActivityRouter(ctx: AppContext): Router {
  const router = Router();
  const { db } = ctx.database;

  router.get('/admin/activity', ...ctx.member, requireRole('admin'), validate({ query }), async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const q = req.query as unknown as z.infer<typeof query>;
    const where = sql.join(
      [
        sql`true`,
        q.actor ? sql`l.actor_id = ${q.actor}` : sql`true`,
        // "/v1/admin/products/…" → area "products".
        q.area ? sql`split_part(l.path, '/', 4) = ${q.area}` : sql`true`,
        q.failed === 'true' ? sql`l.status >= 400` : q.failed === 'false' ? sql`l.status < 400` : sql`true`,
        q.from ? sql`l.created_at >= (${q.from}::date::timestamp at time zone 'Asia/Phnom_Penh')` : sql`true`,
        q.to ? sql`l.created_at < ((${q.to}::date + 1)::timestamp at time zone 'Asia/Phnom_Penh')` : sql`true`,
      ],
      sql` and `,
    );
    const [rows, total, actors, areas] = await Promise.all([
      db.execute<{ id: number; actor_id: string | null; actor: string | null; actor_role: string | null; method: string; path: string; status: number; body: unknown; created_at: Date }>(sql`
        select l.id, l.actor_id, coalesce(u.full_name, u.phone_e164, u.email) as actor, l.actor_role, l.method, l.path, l.status, l.body, l.created_at
        from audit_log l left join users u on u.id = l.actor_id
        where ${where} order by l.id desc limit ${q.pageSize} offset ${(q.page - 1) * q.pageSize}`),
      db.execute<{ n: number }>(sql`select count(*)::int as n from audit_log l where ${where}`),
      db.execute<{ id: string; name: string }>(sql`
        select distinct u.id, coalesce(u.full_name, u.phone_e164, u.email, u.id::text) as name
        from audit_log l join users u on u.id = l.actor_id order by name limit 200`),
      db.execute<{ area: string }>(sql`select distinct split_part(path, '/', 4) as area from audit_log order by 1 limit 100`),
    ]);
    res.json({
      entries: rows.rows.map((r) => ({
        id: r.id,
        actorId: r.actor_id,
        actor: r.actor,
        actorRole: r.actor_role,
        method: r.method,
        path: r.path,
        status: r.status,
        body: r.body,
        createdAt: new Date(r.created_at).toISOString(),
      })),
      total: total.rows[0]?.n ?? 0,
      page: q.page,
      pageSize: q.pageSize,
      actors: actors.rows,
      areas: areas.rows.map((a) => a.area).filter(Boolean),
    });
  });

  return router;
}
