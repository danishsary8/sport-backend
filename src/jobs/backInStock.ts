import { inArray, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { stockAlerts } from '../db/schema/index.js';
import { enqueueMessages } from '../modules/notifications/outbox.js';

/** Alerts nobody linked to Telegram, or that never came back in stock, are dropped after this long. */
const ALERT_DAYS = 90;

/**
 * Sends one Telegram message to everyone waiting for a size that can be sold online again, then marks their
 * alert done. Runs with the sweeper; each alert fires at most once.
 */
export async function checkBackInStock(db: Db, shopUrl: string | undefined): Promise<number> {
  return db.transaction(async (tx) => {
    const buffer = await tx.execute<{ units: number | null }>(sql`select (value->>'units')::int as units from settings where key = 'online_safety_buffer'`);
    const units = buffer.rows[0]?.units ?? 1;
    const due = await tx.execute<{ id: string; chat_id: string; name: string; size: string; slug: string }>(sql`
      select a.id, a.chat_id, coalesce(p.name_i18n->>'en', p.slug) as name, v.size_label as size, p.slug
      from stock_alerts a
      join variants v on v.id = a.variant_id and v.status = 'active'
      join products p on p.id = v.product_id and p.status = 'active'
      where a.notified_at is null and a.chat_id is not null
        and a.created_at >= now() - make_interval(days => ${ALERT_DAYS})
        and (select coalesce(sum(greatest(0, s.on_hand - s.reserved - coalesce(s.online_buffer, ${units}))), 0) from stock s where s.variant_id = v.id) > 0
      order by a.created_at, a.id
      limit 200
      for update of a skip locked`);
    const base = (shopUrl ?? '').replace(/\/$/, '');
    if (due.rows.length) {
      await enqueueMessages(tx, 'telegram', 'back_in_stock', due.rows.map((a) => ({
        recipient: a.chat_id,
        payload: {
          number: '', status: '', totalCents: 0, totalKhr: 0, contactName: '', contactPhone: '', contactChannel: '', fulfillment: '', items: [],
          backInStock: { name: a.name, size: a.size, url: `${base}/p/${a.slug}` },
        },
      })));
      await tx.update(stockAlerts).set({ notifiedAt: sql`now()` }).where(inArray(stockAlerts.id, due.rows.map((a) => a.id)));
    }
    await tx.execute(sql`delete from stock_alerts where notified_at is null and created_at < now() - make_interval(days => ${ALERT_DAYS})`);
    return due.rows.length;
  });
}
