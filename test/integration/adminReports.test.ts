import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Database } from '../../src/db/client.js';
import { bearer, memberApp } from '../helpers/app.js';
import { setProductStock, withCatalog } from '../helpers/catalog.js';
import { JERSEY, payOrder, phnomPenhAddress, placeGuestOrder, variantId } from '../helpers/checkout.js';
import { closeTestDb, testDb } from '../helpers/db.js';

let database: Database;
let ctx: ReturnType<typeof memberApp>;
let admin: string;
let staff: string;
let orderNumber: string;
let totalCents: number;
const q = (text: string, values: unknown[] = []) => database.pool.query(text, values);
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Phnom_Penh' }).format(new Date());

beforeAll(async () => {
  database = await testDb();
  await withCatalog(database);
  ctx = memberApp(database);
  admin = ctx.fake.token({ uid: 'rep-admin', phone: '+85511150001' });
  staff = ctx.fake.token({ uid: 'rep-staff', phone: '+85511150002' });
  for (const t of [admin, staff]) await request(ctx.app).post('/v1/auth/session').set(bearer(t));
  await q("update users set role = 'admin' where firebase_uid = 'rep-admin'");
  await q("update users set role = 'staff' where firebase_uid = 'rep-staff'");
  await setProductStock(database, JERSEY, 20);
  const { body } = await placeGuestOrder(ctx.app, await phnomPenhAddress(database), { variantId: await variantId(database, JERSEY), qty: 3 });
  await payOrder(ctx.app, body.payment!.tranId);
  orderNumber = body.order.number;
  totalCents = body.order.pricing.totalCents;
});
afterAll(closeTestDb);

const get = (path: string, token = admin) => request(ctx.app).get(`/v1/admin${path}`).set(bearer(token));

describe('admin sales reports', () => {
  it('is for admins only and checks the range', async () => {
    expect((await get(`/reports/sales?from=${today()}&to=${today()}`, staff)).status).toBe(403);
    expect((await get('/reports/sales?from=2026-02-01&to=2026-01-01')).status).toBe(400);
    expect((await get('/reports/sales?from=2024-01-01&to=2026-01-01')).status).toBe(400);
    // Dates that look right but do not exist are a clear 400, not a server error.
    for (const bad of ['from=2026-02-31&to=2026-03-01', 'from=2026-01-01&to=2026-13-01', 'from=2026-00-10&to=2026-01-01'])
      expect((await get(`/reports/sales?${bad}`)).status, bad).toBe(400);
    expect((await get('/reports/sales.csv?from=2026-02-30&to=2026-03-01')).status).toBe(400);
  });

  it('counts a paid order in totals, days, stores, payment methods and products', async () => {
    const r = await get(`/reports/sales?from=${today()}&to=${today()}`).expect(200);
    expect(r.body.totals.orders).toBeGreaterThanOrEqual(1);
    expect(r.body.totals.revenueCents).toBeGreaterThanOrEqual(totalCents);
    expect(r.body.totals.units).toBeGreaterThanOrEqual(3);
    expect(r.body.days).toHaveLength(1);
    expect(r.body.days[0].revenueCents).toBe(r.body.totals.revenueCents);
    expect(r.body.byBranch.reduce((n: number, b: { units: number }) => n + b.units, 0)).toBeGreaterThanOrEqual(3);
    expect(r.body.byPaymentMethod.find((m: { method: string }) => m.method === 'aba_khqr')).toBeTruthy();
    expect(r.body.topProducts.find((p: { slug: string }) => p.slug === JERSEY)?.units).toBeGreaterThanOrEqual(3);
    expect(r.body.byCategory.length).toBeGreaterThan(0);

    const empty = await get('/reports/sales?from=2020-01-01&to=2020-01-07').expect(200);
    expect(empty.body.totals.orders).toBe(0);
    expect(empty.body.days).toHaveLength(7);
  });

  it('counts refunds only for the chosen store, like the sales', async () => {
    const userId = (await q("select id from users where firebase_uid = 'rep-admin'")).rows[0].id;
    const orderId = (await q('select id from orders where number = $1', [orderNumber])).rows[0].id;
    const supplied = (await q('select distinct a.branch_id from order_item_allocations a join order_items i on i.id = a.order_item_id where i.order_id = $1', [orderId])).rows.map((r) => r.branch_id as string);
    const other = (await q('select id from branches where id <> all($1::text[]) order by sort limit 1', [supplied])).rows[0].id as string;
    await q("insert into rma_requests (number, order_id, user_id, resolution, status, refund_cents, decided_at) values ('RMA-TEST-REP1', $1, $2, 'refund', 'approved', 1500, now())", [orderId, userId]);
    try {
      const mine = await get(`/reports/sales?from=${today()}&to=${today()}&branch=${supplied[0]}`).expect(200);
      expect(mine.body.totals.refundedCents).toBe(1500);
      const elsewhere = await get(`/reports/sales?from=${today()}&to=${today()}&branch=${other}`).expect(200);
      expect(elsewhere.body.totals.orders).toBe(0);
      expect(elsewhere.body.totals).toMatchObject({ refunds: 0, refundedCents: 0 });
    } finally {
      await q("delete from rma_requests where number = 'RMA-TEST-REP1'");
    }
  });

  it('downloads orders and products as CSV', async () => {
    const o = await get(`/reports/sales.csv?from=${today()}&to=${today()}`).expect(200);
    expect(o.headers['content-type']).toMatch(/text\/csv/);
    expect(o.text).toContain('Order,Paid (Phnom Penh)');
    // Merchandise - discount + delivery - store credit = total, so each row adds up.
    expect(o.text).toContain('Delivery (USD),Store credit (USD),Total (USD)');
    expect(o.text).toContain(orderNumber);
    const p = await get(`/reports/sales.csv?type=products&from=${today()}&to=${today()}`).expect(200);
    expect(p.text).toContain(JERSEY);
  });
});
