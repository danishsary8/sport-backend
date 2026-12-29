import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Database } from '../../src/db/client.js';
import { bearer, memberApp } from '../helpers/app.js';
import { setProductStock, withCatalog } from '../helpers/catalog.js';
import { JERSEY, payOrder, phnomPenhAddress, placeGuestOrder, staffToken, variantId } from '../helpers/checkout.js';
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

  it.each(['sales', 'sales.csv'])('allows 366 inclusive days for %s including leap day', async (path) => {
    const from = '/reports/' + path + '?from=2024-01-01&to=';
    await get(from + '2024-01-01').expect(200);
    await get(from + '2024-12-31').expect(200);
    await get(from + '2025-01-01').expect(400);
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
      expect(mine.body.refundActivity).toMatchObject({ approvedCents: 1500, unmatchedReturns: 1, recordedCents: 0, pendingCents: 0 });
      expect(mine.body.refundActivity.exceptions).toMatchObject([{ orderNumber, kind: 'unmatched_return', returnNumber: 'RMA-TEST-REP1' }]);
      expect(mine.body.totals.refundedCents).toBe(1500);
      expect(mine.body.adjustments).toEqual({ creditSpentCents: 0, approvedReturnsCents: 1500 });
      const elsewhere = await get(`/reports/sales?from=${today()}&to=${today()}&branch=${other}`).expect(200);
      expect(elsewhere.body.refundActivity).toMatchObject({ approvedCents: 0, unmatchedReturns: 0 });
      expect(elsewhere.body.totals.orders).toBe(0);
      expect(elsewhere.body.adjustments.approvedReturnsCents).toBe(0);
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

it('separates return approval, credit and cash and dates a refund by its recording', async () => {
  const id = (await q('select id from orders where number = $1', [orderNumber])).rows[0].id;
  const user = (await q("select id from users where firebase_uid = 'rep-admin'")).rows[0].id;
  await q('update orders set user_id=$1 where id=$2', [user, id]);
  const profile = async () => (await get('/customers/' + user).expect(200)).body.stats;
  const report = async (day = today()) => (await get(`/reports/sales?from=${day}&to=${day}`).expect(200)).body.refundActivity;
  await q(`insert into rma_requests (number, order_id, user_id, resolution, status, refund_cents, decided_at)
    values ('RMA-TEST-MIX', $1, $2, 'refund', 'approved', 1500, '2020-01-01 18:00:00+00')`, [id, user]);
  await q(`insert into store_credit_ledger(user_id, delta_cents, reason, rma_id, created_at)
    select $1, 500, 'rma', id, decided_at from rma_requests where number = 'RMA-TEST-MIX'`, [user]);
  await q(`insert into order_events(order_id, kind, actor, note, created_at)
    values ($1, 'flag', 'system', 'Needs refund: return RMA-TEST-MIX approved ($10.00)', '2020-01-01 18:00:00+00')`, [id]);
  await q('update orders set needs_refund = true where id = $1', [id]);
  expect(await report('2020-01-02')).toMatchObject({ approvedCents: 1500, pendingCents: 1000, recordedCents: 0, creditCents: 500 });
  expect(await profile()).toMatchObject({ refundedCents: 0, creditIssuedCents: 500 });
  await request(ctx.app).post(`/v1/admin/orders/${orderNumber}/refunded`).set(bearer(admin)).send({}).expect(200);
  expect(await report('2020-01-02')).toMatchObject({ pendingCents: 0, recordedCents: 0 });
  expect(await profile()).toMatchObject({ grossPaymentCents: totalCents, refundedCents: 1000, netPaymentCents: totalCents - 1000, creditIssuedCents: 500 });
  expect(await report()).toMatchObject({ approvedCents: 0, recordedCents: 1000, creditCents: 0 });
});

it('includes full cancellations and keeps a cleared flag out of recorded money', async () => {
  const report = async () => (await get(`/reports/sales?from=${today()}&to=${today()}`).expect(200)).body.refundActivity;
  const before = await report();
  for (const action of ['clear-refund-flag', 'refunded']) {
    const { body } = await placeGuestOrder(ctx.app, await phnomPenhAddress(database), { variantId: await variantId(database, JERSEY), qty: 1 });
    await payOrder(ctx.app, body.payment!.tranId);
    const user = (await q("select id from users where firebase_uid = 'rep-staff'")).rows[0].id;
    await q('update orders set user_id=$1 where number=$2', [user, body.order.number]);
    const profile = async () => (await get('/customers/' + user).expect(200)).body.stats;
    const previous = await profile();
    const base = `/v1/admin/orders/${body.order.number}`;
    await request(ctx.app).post(base + '/cancel').set(bearer(admin)).send({ reason: 'Changed mind' }).expect(200);
    const amount = body.order.pricing.totalCents;
    const cancelled = await report();
    expect(cancelled.pendingCents).toBe(before.pendingCents + amount);
    expect(cancelled.exceptions).toEqual(before.exceptions);
    await request(ctx.app).post(base + '/' + action).set(bearer(admin)).send({ note: 'Checked' }).expect(200);
    const paidBack = action === 'refunded' ? amount : 0;
    expect(await profile()).toMatchObject({
      grossPaymentCents: previous.grossPaymentCents,
      refundedCents: previous.refundedCents + paidBack,
      netPaymentCents: previous.netPaymentCents - paidBack,
    });
    expect(await report()).toMatchObject({ pendingCents: before.pendingCents, recordedCents: before.recordedCents + (action === 'refunded' ? amount : 0) });
  }
});

it('counts restored order credit separately from a late payment and ignores goodwill credit', async () => {
  const user = (await q("select id from users where firebase_uid = 'rep-admin'")).rows[0].id;
  const { body } = await placeGuestOrder(ctx.app, await phnomPenhAddress(database), { variantId: await variantId(database, JERSEY), qty: 1 });
  const id = (await q("update orders set status = 'expired', payment_status = 'paid', needs_refund = true where number = $1 returning id", [body.order.number])).rows[0].id;
  await q(`insert into store_credit_ledger(user_id, delta_cents, reason, order_id, created_at)
    values ($1, 700, 'order_restore', $2, '2021-05-01 12:00:00+00'), ($1, 900, 'admin', null, '2021-05-01 12:00:00+00')`, [user, id]);
  await q(`insert into order_events(order_id, kind, actor, note, created_at)
    values ($1, 'flag', 'system', 'Needs refund: paid after the order expired; the items are no longer in stock', '2021-05-01 12:00:00+00')`, [id]);
  const report = await get('/reports/sales?from=2021-05-01&to=2021-05-01').expect(200);
  expect(report.body.refundActivity).toMatchObject({ creditCents: 700, approvedCents: 0, pendingCents: body.order.pricing.totalCents });
});

it('compares distinct buyers across adjacent Phnom Penh days and sums repeat takings', async () => {
  let repeatRevenueCents = 0;
  let previous = 0;
  for (const hour of [16, 17, 18]) {
    const { body } = await placeGuestOrder(ctx.app, await phnomPenhAddress(database), { variantId: await variantId(database, JERSEY), qty: 1 });
    await payOrder(ctx.app, body.payment!.tranId);
    await q('update orders set paid_at = $1 where number = $2', [`2022-01-01 ${hour}:00:00+00`, body.order.number]);
    if (hour === 16) previous = body.order.pricing.totalCents;
    else repeatRevenueCents += body.order.pricing.totalCents;
  }
  const path = '/reports/sales?from=2022-01-02&to=2022-01-02';
  const report = (await get(path).expect(200)).body;
  expect(report.previousPeriod).toEqual({ orders: 1, revenueCents: previous, averageOrderCents: previous });
  expect(report.purchasing).toEqual({ previousCustomers: 1, retainedCustomers: 1, repeatCustomers: 1, repeatRevenueCents });
  expect(report.days).toEqual([{ date: '2022-01-02', orders: 2, revenueCents: repeatRevenueCents }]);
  expect((await get(path + '&branch=absent').expect(200)).body.purchasing).toEqual({
    previousCustomers: 0, retainedCustomers: 0, repeatCustomers: 0, repeatRevenueCents: 0,
  });
});

it('reconciles split merchandise down to the cent in each breakdown and product export', async () => {
  const { body } = await placeGuestOrder(ctx.app, await phnomPenhAddress(database), { variantId: await variantId(database, JERSEY), qty: 2 });
  await payOrder(ctx.app, body.payment!.tranId);
  const order = (await q("update orders set paid_at='2023-02-01 10:00+07' where number=$1 returning id", [body.order.number])).rows[0].id;
  const line = (await q('update order_items set unit_price_cents=51, discount_cents=1, line_total_cents=101 where order_id=$1 returning id', [order])).rows[0].id;
  await q('delete from order_item_allocations where order_item_id=$1', [line]);
  await q('insert into order_item_allocations select $1, id, 1 from branches order by id limit 2', [line]);
  const range = '?from=2023-02-01&to=2023-02-01';
  const all = (await get('/reports/sales' + range).expect(200)).body;
  expect(all.byBranch.map((r: { revenueCents: number }) => r.revenueCents)).toEqual([51, 50]);
  for (const store of all.byBranch) {
    const query = range + '&branch=' + store.id;
    const report = (await get('/reports/sales' + query).expect(200)).body;
    for (const rows of [report.byBranch, report.byCategory, report.byBrand, report.topProducts]) {
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ units: 1, revenueCents: store.revenueCents });
    }
    const csv = await get('/reports/sales.csv' + query + '&type=products').expect(200);
    expect(csv.text.trim()).toMatch(new RegExp(',1,0[.]' + store.revenueCents + '$'));
  }
  await q("update orders set paid_at = case when id=$1 then now() else '2022-01-01'::timestamptz end where payment_status='paid'", [order]);
  for (const store of all.byBranch) {
    const token = await staffToken(ctx.app, database, ctx.fake, 'sales-' + store.id, 'staff', store.id);
    const overview = (await get('/overview/sales', token).expect(200)).body;
    expect(overview.topProducts[0]).toMatchObject({ qty: 1, revenueCents: store.revenueCents });
    expect(overview.byCategory[0].revenueCents).toBe(store.revenueCents);
  }
});

it('keeps aggregate cents above the signed integer limit', async () => {
  await q("update orders set merchandise_cents=1500000000, total_cents=1500000000, discount_cents=0, shipping_cents=0, credit_cents=0, paid_at='2023-03-01 10:00+07' where id in (select id from orders where payment_status='paid' and status not in ('cancelled','expired') limit 2)");
  const report = (await get('/reports/sales?from=2023-03-01&to=2023-03-01').expect(200)).body;
  expect(report.totals.revenueCents).toBe(3000000000);
  expect(report.days[0].revenueCents).toBe(3000000000);
  await q("update orders set paid_at=now() where paid_at='2023-03-01 10:00+07'");
  expect((await get('/overview').expect(200)).body.today.revenueCents).toBeGreaterThanOrEqual(3000000000);
  expect((await get('/overview/sales').expect(200)).body.totals.revenueCents).toBeGreaterThanOrEqual(3000000000);
});

it('rejects an oversized CSV before writing and streams exact-limit results across batches', async () => {
  const { exportCsv } = await import('../../src/modules/admin/exportCsv.js');
  const { sql } = await import('drizzle-orm');
  const { default: express } = await import('express');
  const app = express();
  let formatted = 0;
  app.get('/:count', async (req, res) => {
    await exportCsv<{ n: number }>(database.db, res, {
      query: sql`select generate_series(1, ${Number(req.params.count)}::int) as n`,
      maxRows: 50000, filename: 'report.csv', header: ['Row'],
      values: ({ n }) => { formatted++; return [String(n)]; },
    });
  });
  await request(app).get('/50001').expect(413);
  expect(formatted).toBe(0);
  const csv = await request(app).get('/50000').expect(200);
  expect(formatted).toBe(50000);
  expect(csv.text.trim().split('\r\n')).toHaveLength(50001);
  expect(csv.text.endsWith('50000\r\n')).toBe(true);
}, 15000);

it('drills into open finance exceptions by period and store without inflating known refunds', async () => {
  const { body } = await placeGuestOrder(ctx.app, await phnomPenhAddress(database), { variantId: await variantId(database, JERSEY), qty: 1 });
  await payOrder(ctx.app, body.payment!.tranId);
  const number = body.order.number;
  const id = (await q('update orders set needs_refund=true where number=$1 returning id', [number])).rows[0].id;
  const report = async (branch = '') => (await get('/reports/sales?from=2019-05-02&to=2019-05-02' + branch).expect(200)).body.refundActivity;
  await q(`insert into order_events(order_id, kind, actor, note, created_at) values
    ($1,'flag','system','Needs refund: paid twice (attempt 1)','2019-05-01 17:00+00'),
    ($1,'flag','system','Needs refund: approved, but the payment service did not report the amount: private detail','2019-05-02 08:00+00'),
    ($1,'flag','system','Needs refund: outside period','2019-05-02 17:00+00')`, [id]);
  const activity = await report();
  expect(activity).toMatchObject({ pendingCents: 0, recordedCents: 0, approvedCents: 0, exceptions: [
    { orderNumber: number, kind: 'unknown_refund', attempt: null, paymentCents: null },
    { orderNumber: number, kind: 'duplicate_payment', attempt: 1, paymentCents: body.order.pricing.totalCents },
  ] });
  expect(JSON.stringify(activity)).not.toContain('private detail');
  expect((await report('&branch=missing')).exceptions).toEqual([]);
  await q(`insert into order_events(order_id, kind, actor, note) values ($1,'flag','admin','Refund flag cleared: checked')`, [id]);
  expect((await report()).exceptions).toEqual([]);
});
