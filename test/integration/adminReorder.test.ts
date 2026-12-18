import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Database } from '../../src/db/client.js';
import { bearer, memberApp } from '../helpers/app.js';
import { setProductStock, withCatalog } from '../helpers/catalog.js';
import { BOOT, staffToken, variantId } from '../helpers/checkout.js';
import { closeTestDb, testDb } from '../helpers/db.js';

let database: Database;
let ctx: ReturnType<typeof memberApp>;
let admin: string;
let branchA: string;
let branchB: string;
const q = (text: string, values: unknown[] = []) => database.pool.query(text, values);

beforeAll(async () => {
  database = await testDb();
  await withCatalog(database);
  ctx = memberApp(database);
  admin = ctx.fake.token({ uid: 'reo-admin', phone: '+85511170001' });
  await request(ctx.app).post('/v1/auth/session').set(bearer(admin));
  await q("update users set role = 'admin' where firebase_uid = 'reo-admin'");
  const branches = (await q('select id from branches order by id')).rows.map((r) => r.id as string);
  [branchA, branchB] = branches as [string, string];
  await setProductStock(database, BOOT, 50);
  const v = await variantId(database, BOOT);
  await q('update stock set on_hand = 0, reserved = 0 where variant_id = $1', [v]);
  await q('update stock set on_hand = 1 where variant_id = $1 and branch_id = $2', [v, branchA]);
  // Sold 6 at the counter in branch A recently.
  await q("insert into stock_movements (variant_id, branch_id, delta_on_hand, reason) values ($1, $2, -6, 'store_sale')", [v, branchA]);
});
afterAll(closeTestDb);

describe('reorder list', () => {
  it('lists low sizes with sales speed and a suggested order; CSV too', async () => {
    const v = await variantId(database, BOOT);
    const r = await request(ctx.app).get('/v1/admin/stock/reorder?threshold=2').set(bearer(admin)).expect(200);
    const row = r.body.items.find((i: { variantId: string }) => i.variantId === v);
    expect(row).toBeTruthy();
    expect(row.sold).toBe(6);
    expect(row.available).toBeLessThanOrEqual(2);
    expect(row.suggested).toBeGreaterThan(0);
    expect(r.body.threshold).toBe(2);

    const csv = await request(ctx.app).get('/v1/admin/stock/reorder?threshold=2&format=csv').set(bearer(admin)).expect(200);
    expect(csv.text).toContain('Suggested order');
    expect(csv.text).toContain(row.sku);
  });

  it('projects branch shortages above the low line and exports the same demand', async () => {
    const path = `/v1/admin/stock/reorder?branch=${branchA}&threshold=0&days=30&cover=14`;
    const get = (suffix: string) => request(ctx.app).get(path + suffix).set(bearer(admin)).expect(200);
    const variant = await variantId(database, BOOT);
    expect((await get('')).body.items).not.toContainEqual(expect.objectContaining({ variantId: variant }));
    const forecast = (await get('&mode=forecast')).body;
    expect(forecast.items).toEqual([expect.objectContaining({ variantId: variant, available: 1, demand: 3, suggested: 2 })]);
    expect(forecast.suggestedUnits).toBe(2);
    const delayed = await get('&mode=forecast&lead=10');
    expect(delayed.body.items[0]).toMatchObject({ demand: 5, shortage: 1, suggested: 4 });
    expect((await get('&mode=forecast&lead=10&format=csv')).text).toContain('Short before delivery (10 days)');
    await request(ctx.app).get(path + '&lead=91').set(bearer(admin)).expect(400);
    const csv = (await get('&mode=forecast&format=csv')).text;
    expect(csv).toContain('Forecast units (14 days)');
    expect(csv.trim()).toMatch(/,3,2$/);
    const staff = await staffToken(ctx.app, database, ctx.fake, 'forecast-staff', 'staff', branchB);
    const other = await request(ctx.app).get(path + '&mode=forecast').set(bearer(staff)).expect(200);
    expect(other.body.items).toEqual([]);
  });

  it('keeps branch staff to their own store', async () => {
    const staff = await staffToken(ctx.app, database, ctx.fake, 'reo-staff', 'staff', branchB);
    const r = await request(ctx.app).get(`/v1/admin/stock/reorder?branch=${branchA}&threshold=2`).set(bearer(staff)).expect(200);
    expect(r.body.branch).toBe(branchB);
    const v = await variantId(database, BOOT);
    expect(r.body.items.find((i: { variantId: string }) => i.variantId === v)?.sold ?? 0).toBe(0);
    expect((await request(ctx.app).get('/v1/admin/stock/reorder?branch=nope').set(bearer(admin))).status).toBe(400);
  });
});

it('ranks before paging and exports the complete list across batches', async () => {
  const id = await variantId(database, BOOT);
  await q(`insert into variants(product_id, color_id, size_label, size_sort, sku, price_cents)
    select product_id, color_id, 'extra-' || n, n, 'EXTRA-' || n, 100
    from variants cross join generate_series(1, 1100) n where id = $1`, [id]);
  const path = '/v1/admin/stock/reorder?threshold=2';
  const get = (suffix: string) => request(ctx.app).get(path + suffix).set(bearer(admin)).expect(200);
  const first = (await get('&pageSize=25')).body;
  expect(first.items).toHaveLength(25);
  expect(first.items[0].variantId).toBe(id);
  expect(first.total).toBeGreaterThan(1100);
  const idle = (await get('&priority=idle&pageSize=25&page=41')).body;
  expect(idle.total).toBe(first.counts.idle);
  expect(idle.items).toHaveLength(25);
  expect(idle.suggestedUnits).toBeGreaterThanOrEqual(3300);
  const soon = (await get('&priority=soon')).body;
  expect(soon.items).toEqual([expect.objectContaining({ variantId: id, suggested: 7 })]);
  expect(soon.total).toBe(1);
  const csv = (await get('&format=csv&pageSize=25&page=2')).text.trim().split('\r\n');
  expect(csv).toHaveLength(first.total + 1);
  expect(csv.filter((line) => line.includes('EXTRA-'))).toHaveLength(1100);
  expect(csv[1]).toContain(first.items[0].sku);
});
