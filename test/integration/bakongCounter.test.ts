import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Database } from '../../src/db/client.js';
import { dbBakongCounter } from '../../src/modules/payments/bakong/counter.js';
import { closeTestDb, testDb } from '../helpers/db.js';

let database: Database;
beforeAll(async () => {
  database = await testDb();
  await database.pool.query("delete from settings where key = 'bakong_daily_checks'");
});
afterAll(async () => {
  await database.pool.query("delete from settings where key = 'bakong_daily_checks'");
  await closeTestDb();
});

describe('Bakong daily check counter (database)', () => {
  it('counts across restarts, stops at the limit and starts again the next day', async () => {
    expect(await dbBakongCounter(database.db).take('2026-11-28', 2)).toBe(1);
    // A "restarted server" (a new counter) keeps counting from the database.
    expect(await dbBakongCounter(database.db).take('2026-11-28', 2)).toBe(2);
    expect(await dbBakongCounter(database.db).take('2026-11-28', 2)).toBeNull();
    expect(await dbBakongCounter(database.db).take('2026-11-29', 2)).toBe(1);
  });

  it('never gives the last check twice when servers ask at the same time', async () => {
    const counter = dbBakongCounter(database.db);
    const got = await Promise.all(Array.from({ length: 10 }, () => counter.take('2026-12-01', 5)));
    expect(got.filter((n) => n !== null).sort()).toEqual([1, 2, 3, 4, 5]);
  });
});
