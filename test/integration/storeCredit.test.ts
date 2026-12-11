import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '../../src/db/client.js';
import { seed } from '../../src/db/seed/index.js';
import { expireOrder } from '../../src/jobs/sweeper.js';
import { bearer, memberApp } from '../helpers/app.js';
import { setProductStock, withCatalog } from '../helpers/catalog.js';
import { guestOrder, idem, JERSEY, phnomPenhAddress, staffToken, variantId } from '../helpers/checkout.js';
import { closeTestDb, testDb } from '../helpers/db.js';

let database: Database;
let ctx: ReturnType<typeof memberApp>;
let address: Awaited<ReturnType<typeof phnomPenhAddress>>;
let jersey: string;
let member: string;
let memberId: string;
let admin: string;
let staff: string;
const q = (text: string, values: unknown[] = []) => database.pool.query(text, values);
const balance = async () => (await request(ctx.app).get('/v1/me/credit').set(bearer(member)).expect(200)).body.balanceCents as number;
const giveCredit = (cents: number, token = admin) => request(ctx.app).post(`/v1/admin/customers/${memberId}/credit`).set(bearer(token)).send({ deltaCents: cents, note: 'Goodwill' });

async function place(useStoreCredit: boolean, qty = 1) {
  await request(ctx.app).post('/v1/cart/items').set(bearer(member)).send({ variantId: jersey, qty }).expect(200);
  return (await request(ctx.app).post('/v1/orders').set(bearer(member)).set(idem()).send({ ...guestOrder(address), useStoreCredit }).expect(201)).body;
}

beforeAll(async () => {
  database = await testDb();
  await withCatalog(database);
  await seed(database.db);
  address = await phnomPenhAddress(database);
  jersey = await variantId(database, JERSEY, 'M');
});
afterAll(closeTestDb);
beforeEach(async () => {
  await q('delete from carts');
  await q('delete from orders');
  await q('delete from store_credit_ledger');
  await setProductStock(database, JERSEY, 10);
  ctx = memberApp(database);
  member = ctx.fake.token({ uid: 'credit-member', phone: '+85512009999' });
  await request(ctx.app).post('/v1/auth/session').set(bearer(member)).expect(200);
  memberId = (await q("select id from users where firebase_uid = 'credit-member'")).rows[0].id;
  admin = await staffToken(ctx.app, database, ctx.fake, 'credit-admin', 'admin');
  staff = await staffToken(ctx.app, database, ctx.fake, 'credit-staff', 'staff');
});

describe('store credit', () => {
  it('admins add or remove credit with a reason; staff can only look; balance never goes below zero', async () => {
    expect((await giveCredit(500, staff)).status).toBe(403);
    expect((await giveCredit(500)).body.balanceCents).toBe(500);
    expect((await giveCredit(-600)).status).toBe(400);
    expect((await request(ctx.app).post(`/v1/admin/customers/${memberId}/credit`).set(bearer(admin)).send({ deltaCents: 100 })).status).toBe(400);
    const seen = await request(ctx.app).get(`/v1/admin/customers/${memberId}/credit`).set(bearer(staff)).expect(200);
    expect(seen.body).toMatchObject({ balanceCents: 500, history: [{ deltaCents: 500, reason: 'admin', note: 'Goodwill' }] });
  });

  it('spends part of an order with credit; the rest is paid as usual; cancelling gives the credit back', async () => {
    await giveCredit(1000).expect(200);
    const body = await place(true);
    const full = body.order.pricing.totalCents + 1000;
    expect(body.order.pricing.creditCents).toBe(1000);
    expect(body.payment).not.toBeNull();
    expect(body.order.paymentStatus).toBe('unpaid');
    expect(await balance()).toBe(0);
    const row = (await q('select total_cents, credit_cents from orders')).rows[0];
    expect(row.total_cents + row.credit_cents).toBe(full);

    await q("update orders set contact_email = 'credit@example.com'");
    await request(ctx.app).post(`/v1/admin/orders/${body.order.number}/cancel`).set(bearer(admin)).send({ reason: 'Customer asked' }).expect(200);
    expect(await balance()).toBe(1000);
    // The customer hears the credit is back; nothing was paid, so no refund is promised.
    const told = (await q("select payload from notification_outbox where template = 'status_changed' and payload->>'status' = 'cancelled' and payload->>'number' = $1", [body.order.number])).rows;
    expect(told.map((r) => r.payload.cancelled)).toEqual([{ refundCents: 0, creditBackCents: 1000 }]);
    // A second restore is never made.
    expect((await q("select count(*)::int as n from store_credit_ledger where reason = 'order_restore'")).rows[0].n).toBe(1);
  });

  it('pays a whole order with credit: no payment screen, the order is paid and confirmed at once', async () => {
    await giveCredit(100_000).expect(200);
    const body = await place(true);
    expect(body.order.pricing.totalCents).toBe(0);
    expect(body.order.paymentStatus).toBe('paid');
    expect(body.order.status).toBe('confirmed');
    expect(body.payment).toBeNull();
    expect(await balance()).toBe(100_000 - body.order.pricing.creditCents);
  });

  it('does not touch credit unless the customer asks, and gives it back when an unpaid order expires', async () => {
    await giveCredit(800).expect(200);
    const plain = await place(false);
    expect(plain.order.pricing.creditCents).toBe(0);
    expect(await balance()).toBe(800);

    await q('delete from carts');
    const used = await place(true);
    expect(await balance()).toBe(0);
    const orderId = (await q('select id from orders where number = $1', [used.order.number])).rows[0].id;
    await expireOrder(
      { database, payments: ctx.payments, now: () => new Date(Date.now() + 31 * 60_000) },
      orderId,
    );
    expect((await q('select status from orders where id = $1', [orderId])).rows[0].status).toBe('expired');
    expect(await balance()).toBe(800);
  });
});
