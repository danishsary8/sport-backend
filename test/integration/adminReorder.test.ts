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

  it('keeps branch staff to their own store', async () => {
    const staff = await staffToken(ctx.app, database, ctx.fake, 'reo-staff', 'staff', branchB);
    const r = await request(ctx.app).get(`/v1/admin/stock/reorder?branch=${branchA}&threshold=2`).set(bearer(staff)).expect(200);
    expect(r.body.branch).toBe(branchB);
    const v = await variantId(database, BOOT);
    expect(r.body.items.find((i: { variantId: string }) => i.variantId === v)?.sold ?? 0).toBe(0);
    expect((await request(ctx.app).get('/v1/admin/stock/reorder?branch=nope').set(bearer(admin))).status).toBe(400);
  });
});
