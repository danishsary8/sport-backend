import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Database } from '../../src/db/client.js';
import { checkLowStock } from '../../src/jobs/lowStock.js';
import { FakeNotifier } from '../../src/modules/notifications/notifier.js';
import { processOutbox } from '../../src/modules/notifications/outbox.js';
import { withCatalog } from '../helpers/catalog.js';
import { closeTestDb, testDb } from '../helpers/db.js';

let database: Database;
const q = (text: string, values: unknown[] = []) => database.pool.query(text, values);
let variantId: string;

beforeAll(async () => {
  database = await testDb();
  await withCatalog(database);
  await q("delete from settings where key in ('low_stock_alert', 'low_stock_alert_state')");
  await q('delete from notification_outbox');
  // One active size with plenty, everything else well stocked too.
  await q("update stock set on_hand = 50, reserved = 0");
  variantId = (await q("select v.id from variants v join products p on p.id = v.product_id where p.status = 'active' order by v.sku limit 1")).rows[0].id;
});
afterAll(async () => {
  await q("delete from settings where key in ('low_stock_alert', 'low_stock_alert_state')");
  await q('delete from notification_outbox');
  await closeTestDb();
});

describe('low-stock alert', () => {
  it('remembers today on the first run, then alerts once for each size that runs low, and again after a restock', async () => {
    expect(await checkLowStock(database.db)).toBe(0);
    await q('update stock set on_hand = 1 where variant_id = $1', [variantId]);
    await q('update stock set on_hand = 0 where variant_id = $1 and branch_id <> (select min(branch_id) from stock where variant_id = $1)', [variantId]);
    expect(await checkLowStock(database.db)).toBe(1);
    expect(await checkLowStock(database.db)).toBe(0);

    const telegram = new FakeNotifier('telegram');
    await processOutbox(database.db, { telegram, email: new FakeNotifier('email') }, new Date());
    expect(telegram.sent).toHaveLength(1);
    expect(telegram.sent[0]!.to).toBe('ops');
    expect(telegram.sent[0]!.text).toMatch(/^📦 Running low \(1\):\n• .+ \(.+\): 1 left\nRestock in Admin → Stock\.$/);

    await q('update stock set on_hand = 20 where variant_id = $1', [variantId]);
    expect(await checkLowStock(database.db)).toBe(0);
    await q('update stock set on_hand = 0 where variant_id = $1', [variantId]);
    expect(await checkLowStock(database.db)).toBe(1);
  });

  it('leaves out sizes the shop no longer sells', async () => {
    await q('update stock set on_hand = 50, reserved = 0');
    await q("delete from settings where key = 'low_stock_alert_state'");
    expect(await checkLowStock(database.db)).toBe(0);
    const other = (await q("select v.id from variants v join products p on p.id = v.product_id where p.status = 'active' and v.id <> $1 order by v.sku limit 1", [variantId])).rows[0].id;
    await q("update variants set status = 'inactive' where id = $1", [other]);
    try {
      await q('update stock set on_hand = 0 where variant_id = $1', [other]);
      expect(await checkLowStock(database.db)).toBe(0);
    } finally {
      await q("update variants set status = 'active' where id = $1", [other]);
    }
  });

  it('says how many more sizes ran low when the list is too long to show', async () => {
    await q('update stock set on_hand = 50, reserved = 0');
    await q("delete from settings where key = 'low_stock_alert_state'");
    await q('delete from notification_outbox');
    expect(await checkLowStock(database.db)).toBe(0);
    await q(`update stock set on_hand = 0 where variant_id in (
      select v.id from variants v join products p on p.id = v.product_id where p.status = 'active' and v.status = 'active' order by v.sku limit 45)`);
    expect(await checkLowStock(database.db)).toBe(45);
    const telegram = new FakeNotifier('telegram');
    await processOutbox(database.db, { telegram, email: new FakeNotifier('email') }, new Date());
    const text = telegram.sent[0]!.text;
    expect(text.startsWith('📦 Running low (45):')).toBe(true);
    expect(text.split('\n').filter((l) => l.startsWith('• '))).toHaveLength(40);
    expect(text).toContain('…and 5 more: see Admin → Reorder.');
  });

  it('is off when the setting is 0', async () => {
    await q("insert into settings (key, value) values ('low_stock_alert', '{\"units\": 0}') on conflict (key) do update set value = excluded.value");
    await q("update stock set on_hand = 0");
    expect(await checkLowStock(database.db)).toBe(0);
  });
});
