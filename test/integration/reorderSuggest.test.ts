import { sql } from 'drizzle-orm';
import { afterAll, expect, it } from 'vitest';
import { suggestQty } from '../../src/modules/admin/reorderRouter.js';
import { closeTestDb, testDb } from '../helpers/db.js';

afterAll(closeTestDb);

it.each([
  // available, sold, cover, expected
  [1, 30, 30, 31],
  [0, 15, 14, 9],
  [2, 0, 30, 1],
  [0, 0, 30, 3],
  [50, 1, 30, 0],
  [0, 31, 30, 33],
] as const)('suggests stock for %i available, %i sold and %i days of cover', async (available, sold, cover, expected) => {
  const { db } = await testDb();
  const result = await db.execute(sql`
    select ${suggestQty(30, cover, 2)} as quantity
    from (select ${available}::int as available, ${sold}::int as sold) sizes`);
  expect(result.rows[0]?.quantity).toBe(expected);
});
