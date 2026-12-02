import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Database } from '../../src/db/client.js';
import { bearer, memberApp } from '../helpers/app.js';
import { setProductStock, withCatalog } from '../helpers/catalog.js';
import { JERSEY, phnomPenhAddress, placeGuestOrder, setStockAt, variantId } from '../helpers/checkout.js';
import { closeTestDb, testDb } from '../helpers/db.js';

let database: Database;
let ctx: ReturnType<typeof memberApp>;
let admin: string;
let staff: string;
let staff2: string;
let branchStaff: string;
let customerId: string;
let orderNumber: string;
const q = (text: string, values: unknown[] = []) => database.pool.query(text, values);

beforeAll(async () => {
  database = await testDb();
  await withCatalog(database);
  ctx = memberApp(database);
  admin = ctx.fake.token({ uid: 'cust-admin', phone: '+85511140001' });
  staff = ctx.fake.token({ uid: 'cust-staff', phone: '+85511140002' });
  staff2 = ctx.fake.token({ uid: 'cust-staff2', phone: '+85511140003' });
  branchStaff = ctx.fake.token({ uid: 'cust-branch-staff', phone: '+85511140004' });
  const customer = ctx.fake.token({ uid: 'cust-customer', phone: '+85512345678' });
  for (const t of [admin, staff, staff2, branchStaff, customer]) await request(ctx.app).post('/v1/auth/session').set(bearer(t));
  await q("update users set role = 'admin' where firebase_uid = 'cust-admin'");
  await q("update users set role = 'staff' where firebase_uid in ('cust-staff', 'cust-staff2')");
  await q("update users set role = 'staff', staff_branch_id = 'sonthormuk' where firebase_uid = 'cust-branch-staff'");
  customerId = (await q("select id from users where firebase_uid = 'cust-customer'")).rows[0].id;
  await q('insert into loyalty_accounts (user_id, points_balance, lifetime_spend_cents, tier) values ($1, 120, 15000, $2) on conflict (user_id) do update set points_balance = 120, tier = $2', [customerId, 'silver']);
  await setProductStock(database, JERSEY, 20);
  // A guest order with the customer's phone number (012 345 678).
  const jersey = await variantId(database, JERSEY);
  await setStockAt(database, jersey, { sonthormuk: 20 });
  const { body } = await placeGuestOrder(ctx.app, await phnomPenhAddress(database), { variantId: jersey, qty: 2 });
  orderNumber = body.order.number;
});
afterAll(async () => {
  await q('delete from customer_notes');
  await closeTestDb();
});

const api = (method: 'get' | 'post' | 'patch' | 'delete', path: string, token: string, body?: object) => {
  const r = request(ctx.app)[method](`/v1/admin${path}`).set(bearer(token));
  return body ? r.send(body) : r;
};

describe('admin customer profile', () => {
  it('reserves shop-wide customer records and notes for shop-wide staff', async () => {
    const orderPath = `/orders/${orderNumber}`;
    const storeOrder = await api('get', orderPath, branchStaff).expect(200);
    expect(storeOrder.body.customerId).toBeNull();
    const shopOrder = await api('get', orderPath, admin).expect(200);
    expect(shopOrder.body.customerId).toBe(customerId);
    const notesPath = `/customers/${customerId}/notes`;
    const note = (await api('post', notesPath, admin, { body: 'Shop-wide note' }).expect(201)).body.note;
    await api('get', `/customers/${customerId}`, branchStaff).expect(403);
    await api('get', `/customers/${customerId}/credit`, branchStaff).expect(403);
    await api('post', notesPath, branchStaff, { body: 'Store note' }).expect(403);
    await api('patch', `${notesPath}/${note.id}`, branchStaff, { pinned: true }).expect(403);
    await api('delete', `${notesPath}/${note.id}`, branchStaff).expect(403);
    await api('delete', `${notesPath}/${note.id}`, admin).expect(204);
  });

  it('shows orders (including guest orders with the same phone), stats and points to staff', async () => {
    const customer = ctx.fake.token({ uid: 'cust-customer', phone: '+85512345678' });
    expect((await api('get', `/customers/${customerId}`, customer)).status).toBe(403);
    expect((await api('get', '/customers/not-a-uuid', staff)).status).toBe(404);
    const r = await api('get', `/customers/${customerId}`, staff).expect(200);
    expect(r.body.user.phone).toBe('+85512345678');
    expect(r.body.stats.orders).toBeGreaterThanOrEqual(1);
    expect(r.body.orders[0]).toMatchObject({ guest: true, items: 2 });
    expect(r.body.loyalty).toEqual({ points: 120, lifetimeSpendCents: 15000, tier: 'silver' });
    expect(Array.isArray(r.body.addresses)).toBe(true);
    expect(r.body.notes).toEqual([]);
  });

  it('adds, pins and deletes private notes; only the author or an admin may delete', async () => {
    expect((await api('post', `/customers/${customerId}/notes`, staff, { body: '  ' })).status).toBe(400);
    const n = (await api('post', `/customers/${customerId}/notes`, staff, { body: 'Wears EU 42 boots' }).expect(201)).body.note;
    await api('post', `/customers/${customerId}/notes`, staff, { body: 'Second' }).expect(201);
    await api('patch', `/customers/${customerId}/notes/${n.id}`, staff, { pinned: true }).expect(200);
    const notes = (await api('get', `/customers/${customerId}`, admin)).body.notes;
    expect(notes[0]).toMatchObject({ body: 'Wears EU 42 boots', pinned: true });
    expect(notes[0].author).toBe('+85511140002');

    expect((await api('delete', `/customers/${customerId}/notes/${n.id}`, staff2)).status).toBe(403);
    await api('delete', `/customers/${customerId}/notes/${n.id}`, admin).expect(204);
    expect((await api('delete', `/customers/${customerId}/notes/${n.id}`, staff)).status).toBe(404);
  });
});
