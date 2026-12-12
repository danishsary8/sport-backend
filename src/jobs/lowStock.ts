import { sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { enqueueMessage } from '../modules/notifications/outbox.js';

const STATE_KEY = 'low_stock_alert_state';
export const DEFAULT_LOW_STOCK_UNITS = 2;

/**
 * Low-stock alert: active sizes of active products with this many or fewer left to sell (on hand minus reserved, all
 * stores) go to the shop's Telegram chat, once each. A size that is restocked above the line and runs low again
 * is sent again. Sizes that are already at 0 count too (sold out). The line is the low_stock_alert setting (0 = off).
 */
export async function checkLowStock(db: Db): Promise<number> {
  const setting = await db.execute<{ units: number | null }>(sql`select (value->>'units')::int as units from settings where key = 'low_stock_alert'`);
  const units = setting.rows[0]?.units ?? DEFAULT_LOW_STOCK_UNITS;
  if (units <= 0) return 0;

  const low = await db.execute<{ id: string; name: string; size: string; units_left: number }>(sql`
    select v.id, coalesce(p.name_i18n->>'en', p.slug) as name, v.size_label as size,
      greatest(coalesce(sum(s.on_hand - s.reserved), 0), 0)::int as units_left
    from variants v
    join products p on p.id = v.product_id and p.status = 'active'
    left join stock s on s.variant_id = v.id
    where v.status = 'active'
    group by v.id, p.name_i18n, p.slug, v.size_label, v.size_sort
    having greatest(coalesce(sum(s.on_hand - s.reserved), 0), 0) <= ${units}
    order by units_left, name, v.size_sort`);

  return db.transaction(async (tx) => {
    // Lock the state row so two servers never send the same alert.
    const prev = await tx.execute<{ ids: string[] | null }>(sql`select value->'ids' as ids from settings where key = ${STATE_KEY} for update`);
    const before = new Set(prev.rows[0]?.ids ?? []);
    const fresh = low.rows.filter((r) => !before.has(r.id));
    const now = low.rows.map((r) => r.id);
    await tx.execute(sql`
      insert into settings (key, value, updated_at) values (${STATE_KEY}, ${JSON.stringify({ ids: now })}::jsonb, now())
      on conflict (key) do update set value = excluded.value, updated_at = now()`);
    // The first run only remembers what is low today: alerts are for sizes that run low from now on.
    if (prev.rows.length === 0 || fresh.length === 0) return 0;
    const shown = fresh.slice(0, 40);
    await enqueueMessage(tx, 'telegram', 'ops', 'low_stock', {
      number: '', status: '', totalCents: 0, totalKhr: 0, contactName: '', contactPhone: '', contactChannel: '', fulfillment: '', items: [],
      lowStock: shown.map((r) => ({ name: r.name, size: r.size, left: r.units_left })),
      // The rest are remembered as sent too, so the message must say they exist.
      lowStockMore: fresh.length - shown.length,
    });
    return fresh.length;
  });
}
