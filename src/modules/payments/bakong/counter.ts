import { sql } from 'drizzle-orm';
import type { Db } from '../../../db/client.js';
import type { BakongCounter } from './client.js';

const KEY = 'bakong_daily_checks';

/**
 * Bakong's daily check count, kept in the settings table so a restart (Render's free plan sleeps when idle)
 * does not start it again at 0. One atomic statement: two servers can never both take the last check.
 */
export function dbBakongCounter(db: Db): BakongCounter {
  return {
    async take(day, limit) {
      const r = await db.execute<{ count: number }>(sql`
        insert into settings (key, value, updated_at) values (${KEY}, jsonb_build_object('day', ${day}::text, 'count', 1), now())
        on conflict (key) do update set
          value = case when settings.value->>'day' = ${day}
            then jsonb_build_object('day', ${day}::text, 'count', (settings.value->>'count')::int + 1)
            else jsonb_build_object('day', ${day}::text, 'count', 1) end,
          updated_at = now()
        where settings.value->>'day' is distinct from ${day} or (settings.value->>'count')::int < ${limit}
        returning (value->>'count')::int as count`);
      return r.rows[0]?.count ?? null;
    },
  };
}
