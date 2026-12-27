import { Writable } from 'node:stream';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '../../src/db/client.js';
import { seed } from '../../src/db/seed/index.js';
import { createLogger } from '../../src/lib/logger.js';
import { bearer, memberApp } from '../helpers/app.js';
import { setProductStock, withCatalog } from '../helpers/catalog.js';
import { BOOT, guestOrder, idem, JERSEY, PAYMENTS_DEFAULT, phnomPenhAddress, setStockAt, staffToken, variantId } from '../helpers/checkout.js';
import { closeTestDb, testDb } from '../helpers/db.js';

let database: Database;
let ctx: ReturnType<typeof memberApp>;
let address: Awaited<ReturnType<typeof phnomPenhAddress>>;
const v = {} as Record<'jerseyM' | 'jerseyL' | 'boot', string>;
const q = (text: string, values: unknown[] = []) => database.pool.query(text, values);
const setPayments = (value: object) => q("update settings set value = $1 where key = 'payment_methods_enabled'", [JSON.stringify(value)]);

beforeAll(async () => {
  database = await testDb();
  await withCatalog(database);
  await seed(database.db);
  await setPayments(PAYMENTS_DEFAULT);
  address = await phnomPenhAddress(database);
  v.jerseyM = await variantId(database, JERSEY, 'M');
  v.jerseyL = await variantId(database, JERSEY, 'L');
  v.boot = await variantId(database, BOOT);
});
afterAll(async () => {
  await setPayments(PAYMENTS_DEFAULT);
  await closeTestDb();
});
beforeEach(async () => {
  await q('delete from carts');
  await q('delete from orders');
  await q('delete from notification_outbox');
  await q("delete from stock_movements where reason <> 'import'");
  await q("update products set status = 'active'");
  await q("update promotions set max_uses_per_user = null, used_count = 0, max_uses = null where code = 'CASTLE10'");
  await setProductStock(database, JERSEY, 10);
  await setProductStock(database, BOOT, 10);
  ctx = memberApp(database);
});

async function guestWithBag(lines: { variantId: string; qty: number }[]) {
  const agent = request.agent(ctx.app);
  for (const line of lines) await agent.post('/v1/cart/items').send(line).expect(200);
  return agent;
}

describe('POST /v1/orders — guest', () => {
  it('places a KHQR order priced exactly like the bag and holds the stock', async () => {
    const agent = await guestWithBag([{ variantId: v.jerseyM, qty: 2 }]);
    const cart = await agent.get('/v1/cart?provinceCode=12&shippingMethodId=pp_rider').expect(200);
    const res = await agent.post('/v1/orders').set(idem()).send(guestOrder(address)).expect(201);

    const { order, payment, orderAccessToken } = res.body;
    expect(order.number).toMatch(/^SC-\d{4}-[0-9A-HJKMNP-TV-Z]{5}$/);
    expect(order.status).toBe('pending_payment');
    expect(order.pricing.totalCents).toBe(cart.body.cart.pricing.totalCents);
    expect(order.pricing.totalKhr).toBe(cart.body.cart.pricing.totalKhr);
    expect(order.items).toHaveLength(1);
    expect(order.items[0]).toMatchObject({ qty: 2, size: 'M', unitPriceCents: cart.body.cart.lines[0].unitPriceCents });
    expect(order.items[0].allocations).toBeUndefined();
    expect(order.shipAddress).toMatchObject({ provinceCode: '12', street: 'St 271, #12', phoneE164: '+85512345678' });
    expect(order.shipAddress.provinceName.en).toBeTruthy();
    expect(payment).toMatchObject({ attempt: 1, method: 'aba_khqr', status: 'pending', instructions: { kind: 'qr' } });
    expect(payment.amountCents).toBe(order.pricing.totalCents);
    expect(typeof orderAccessToken).toBe('string');

    const reserved = await q('select sum(reserved)::int as n from stock where variant_id = $1', [v.jerseyM]);
    expect(reserved.rows[0].n).toBe(2);
    const moves = await q("select ref_id from stock_movements where reason = 'order_reserve'");
    expect(moves.rows.every((m) => m.ref_id === order.number)).toBe(true);

    const row = (await q('select created_at, reserved_until from orders where number = $1', [order.number])).rows[0];
    expect(new Date(row.reserved_until).getTime() - new Date(row.created_at).getTime()).toBeGreaterThan(30 * 60_000 - 5_000);
    expect(new Date(row.reserved_until).getTime() - new Date(row.created_at).getTime()).toBeLessThan(30 * 60_000 + 5_000);

    const after = await agent.get('/v1/cart').expect(200);
    expect(after.body.cart.lines).toEqual([]);
    const outbox = await q('select template, recipient from notification_outbox');
    expect(outbox.rows).toEqual([{ template: 'order_placed', recipient: 'ops' }]);
  });

  it('requires an Idempotency-Key', async () => {
    const agent = await guestWithBag([{ variantId: v.jerseyM, qty: 1 }]);
    const res = await agent.post('/v1/orders').send(guestOrder(address)).expect(400);
    expect(res.body.error.code).toBe('idempotency_key_required');
  });

  it('replays the same key with the same response and one order', async () => {
    const agent = await guestWithBag([{ variantId: v.jerseyM, qty: 1 }]);
    const key = idem();
    const first = await agent.post('/v1/orders').set(key).send(guestOrder(address)).expect(201);
    const second = await agent.post('/v1/orders').set(key).send(guestOrder(address)).expect(201);
    expect(second.body).toEqual(first.body);
    expect((await q('select count(*)::int as n from orders')).rows[0].n).toBe(1);
  });

  it('recovers an already-committed order when saving the final payment response fails', async () => {
    const agent = await guestWithBag([{ variantId: v.jerseyM, qty: 1 }]);
    const key = idem();
    await q(`create function fail_payment_response_test() returns trigger language plpgsql as $$
      begin
        if jsonb_typeof(new.response->'payment') = 'object' then
          raise exception 'Interrupted payment response write';
        end if;
        return new;
      end $$`);
    await q(`create trigger fail_payment_response_test before update on idempotency_keys
      for each row execute function fail_payment_response_test()`);
    try {
      await agent.post('/v1/orders').set(key).send(guestOrder(address)).expect(500);
    } finally {
      await q('drop trigger fail_payment_response_test on idempotency_keys');
      await q('drop function fail_payment_response_test()');
    }
    const { number } = (await q('select number from orders')).rows[0];
    const replay = await agent.post('/v1/orders').set(key).send(guestOrder(address)).expect(201);
    expect(replay.body.order.number).toBe(number);
    expect(replay.body.payment).toBeNull();
    expect(replay.body.paymentError).toMatch(/order.*saved/i);
    await agent.get(`/v1/orders/${number}`).set('X-Order-Token', replay.body.orderAccessToken).expect(200);
    expect((await q('select count(*)::int as n from orders')).rows[0].n).toBe(1);
    expect((await q('select count(*)::int as n from payments')).rows[0].n).toBe(1);
  });

  it('refuses the same key with a different body', async () => {
    const agent = await guestWithBag([{ variantId: v.jerseyM, qty: 1 }]);
    const key = idem();
    await agent.post('/v1/orders').set(key).send(guestOrder(address)).expect(201);
    const res = await agent.post('/v1/orders').set(key).send(guestOrder(address, { note: 'different' })).expect(422);
    expect(res.body.error.code).toBe('idempotency_mismatch');
  });

  it('needs the terms accepted', async () => {
    const agent = await guestWithBag([{ variantId: v.jerseyM, qty: 1 }]);
    await agent.post('/v1/orders').set(idem()).send(guestOrder(address, { acceptTerms: false })).expect(400);
  });

  it('refuses a payment method the shop has switched off', async () => {
    const agent = await guestWithBag([{ variantId: v.jerseyM, qty: 1 }]);
    const res = await agent.post('/v1/orders').set(idem()).send(guestOrder(address, { paymentMethod: 'wing' })).expect(400);
    expect(res.body.error.code).toBe('payment_method_unavailable');
  });

  it('refuses an empty bag', async () => {
    const res = await request(ctx.app).post('/v1/orders').set(idem()).send(guestOrder(address)).expect(400);
    expect(res.body.error.code).toBe('cart_empty');
  });

  it('blocks a bag with an archived item, and the key can be reused after fixing it', async () => {
    const agent = await guestWithBag([
      { variantId: v.jerseyM, qty: 1 },
      { variantId: v.boot, qty: 1 },
    ]);
    await q("update products set status = 'archived' where slug = $1", [BOOT]);
    const key = idem();
    const res = await agent.post('/v1/orders').set(key).send(guestOrder(address)).expect(409);
    expect(res.body.error.code).toBe('checkout_not_ready');
    expect(res.body.error.details.lines[0].problem).toBe('unavailable');
    const cart = await agent.get('/v1/cart').expect(200);
    const archived = cart.body.cart.lines.find((l: { problem: string | null }) => l.problem === 'unavailable');
    await agent.delete(`/v1/cart/items/${archived.id}`).expect(200);
    await agent.post('/v1/orders').set(key).send(guestOrder(address)).expect(201);
  });

  it('refuses pickup at a branch without the stock', async () => {
    await setStockAt(database, v.jerseyM, { sonthormuk: 10 });
    const agent = await guestWithBag([{ variantId: v.jerseyM, qty: 1 }]);
    const res = await agent
      .post('/v1/orders')
      .set(idem())
      .send(guestOrder(address, { fulfillment: 'pickup', pickupBranchId: 'sensok', address: undefined, shippingMethodId: undefined }))
      .expect(409);
    expect(res.body.error.code).toBe('stock_changed');
  });

  it('splits a delivery line across branches', async () => {
    await setStockAt(database, v.jerseyM, { sonthormuk: 3, sensok: 2 });
    const agent = await guestWithBag([{ variantId: v.jerseyM, qty: 3 }]);
    await agent.post('/v1/orders').set(idem()).send(guestOrder(address)).expect(201);
    const allocs = await q('select branch_id, qty from order_item_allocations order by branch_id');
    expect(allocs.rows).toEqual([
      { branch_id: 'sensok', qty: 1 },
      { branch_id: 'sonthormuk', qty: 2 },
    ]);
  });

  it('ignores prices sent by the client', async () => {
    const agent = await guestWithBag([{ variantId: v.jerseyM, qty: 1 }]);
    const cart = await agent.get('/v1/cart').expect(200);
    const res = await agent.post('/v1/orders').set(idem()).send(guestOrder(address, { totalCents: 1, pricing: { totalCents: 1 } })).expect(201);
    expect(res.body.order.pricing.totalCents).toBe(cart.body.cart.pricing.totalCents);
  });

  it('enforces a per-customer promo limit by phone', async () => {
    await q("update promotions set max_uses_per_user = 1 where code = 'CASTLE10'");
    const first = await guestWithBag([{ variantId: v.jerseyM, qty: 1 }]);
    await first.put('/v1/cart/promo').send({ code: 'CASTLE10' }).expect(200);
    const placed = await first.post('/v1/orders').set(idem()).send(guestOrder(address)).expect(201);
    expect(placed.body.order.pricing.discounts.some((d: { kind: string }) => d.kind === 'promo')).toBe(true);
    expect((await q("select used_count from promotions where code = 'CASTLE10'")).rows[0].used_count).toBe(1);

    const second = await guestWithBag([{ variantId: v.jerseyM, qty: 1 }]);
    await second.put('/v1/cart/promo').send({ code: 'CASTLE10' }).expect(200);
    const res = await second.post('/v1/orders').set(idem()).send(guestOrder(address)).expect(409);
    expect(res.body.error.code).toBe('promo_limit_reached');
  });

  it('keeps the order when the payment service fails, so the customer can retry', async () => {
    ctx.payments.failNextCreate();
    const agent = await guestWithBag([{ variantId: v.jerseyM, qty: 1 }]);
    const res = await agent.post('/v1/orders').set(idem()).send(guestOrder(address)).expect(201);
    expect(res.body.payment).toBeNull();
    expect(res.body.paymentError).toMatch(/payment service/i);
    expect(res.body.order.status).toBe('pending_payment');
  });

  it('holds pickup stock for 48 hours for cash on pickup', async () => {
    await setPayments({ ...PAYMENTS_DEFAULT, cash_on_pickup: true });
    try {
      const agent = await guestWithBag([{ variantId: v.jerseyM, qty: 1 }]);
      const res = await agent
        .post('/v1/orders')
        .set(idem())
        .send(guestOrder(address, { fulfillment: 'pickup', pickupBranchId: 'sensok', address: undefined, shippingMethodId: undefined, paymentMethod: 'cash_on_pickup' }))
        .expect(201);
      expect(res.body.order.status).toBe('awaiting_pickup_payment');
      expect(res.body.payment).toBeNull();
      const row = (await q('select created_at, reserved_until from orders')).rows[0];
      expect(new Date(row.reserved_until).getTime() - new Date(row.created_at).getTime()).toBeGreaterThan(48 * 3600_000 - 5_000);
    } finally {
      await setPayments(PAYMENTS_DEFAULT);
    }
  });

  it('runs a cash pilot only for counted stock at the selected branch', async () => {
    ctx = memberApp(database, undefined, { config: { paymentsCashOnly: true, pickupPilotBranchId: 'sonthormuk' } });
    await q("update stock set needs_count = true where variant_id = $1 and branch_id = 'sonthormuk'", [v.jerseyM]);
    const agent = await guestWithBag([{ variantId: v.jerseyM, qty: 1 }]);
    const quote = await agent.post('/v1/checkout/quote').send({ fulfillment: 'pickup', pickupBranchId: 'sonthormuk' }).expect(200);
    expect(quote.body.pickupOnly).toBe(true);
    expect(quote.body.pickupBranches.map((branch: { id: string }) => branch.id)).toEqual(['sonthormuk']);
    expect(quote.body.shippingOptions).toEqual([]);
    expect(quote.body.paymentMethods).toEqual(['cash_on_pickup']);
    expect(quote.body.cart.checkoutReady).toBe(false);
    const delivery = await agent.post('/v1/checkout/quote').send({ fulfillment: 'delivery', shippingMethodId: 'pp_rider', provinceCode: '12' }).expect(200);
    expect(delivery.body.paymentMethods).toEqual([]);
    const branches = await agent.get('/v1/branches').expect(200);
    expect(branches.body.branches.filter((branch: { pickupEnabled: boolean }) => branch.pickupEnabled).map((branch: { id: string }) => branch.id)).toEqual(['sonthormuk']);

    const pickup = (pickupBranchId: string) => guestOrder(address, { fulfillment: 'pickup', pickupBranchId, address: undefined, shippingMethodId: undefined, paymentMethod: 'cash_on_pickup' });
    await agent.post('/v1/orders').set(idem()).send(pickup('sensok')).expect(400);
    await agent.post('/v1/orders').set(idem()).send(pickup('sonthormuk')).expect(409);
    const staff = await staffToken(ctx.app, database, ctx.fake, 'pilot-staff', 'staff', 'sonthormuk');
    await request(ctx.app).post('/v1/admin/stock/count').set(bearer(staff)).send({ variantId: v.jerseyM, branchId: 'sonthormuk', count: 9, note: 'Pilot opening count' }).expect(200);
    const otherStore = await agent.post('/v1/checkout/quote').send({ fulfillment: 'pickup', pickupBranchId: 'sensok' }).expect(200);
    expect(otherStore.body).toMatchObject({ cart: { checkoutReady: false }, paymentMethods: [] });
    const countedDelivery = await agent.post('/v1/checkout/quote').send({ fulfillment: 'delivery', shippingMethodId: 'pp_rider', provinceCode: '12' }).expect(200);
    expect(countedDelivery.body).toMatchObject({ cart: { checkoutReady: false }, paymentMethods: [] });
    const credit = await agent.post('/v1/orders').set(idem()).send({ ...pickup('sonthormuk'), useStoreCredit: true }).expect(400);
    expect(credit.body.error.code).toBe('store_credit_unavailable');
    const placed = await agent.post('/v1/orders').set(idem()).send(pickup('sonthormuk')).expect(201);
    expect(placed.body.payment).toBeNull();
    expect(placed.body.order.status).toBe('awaiting_pickup_payment');
    const collected = await request(ctx.app).post(`/v1/admin/orders/${placed.body.order.number}/collect-cash`).set(bearer(staff)).expect(200);
    expect(collected.body.order).toMatchObject({ status: 'completed', paymentStatus: 'paid' });
  });

  it('never writes the customer phone into the logs', async () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk, _enc, done) {
        lines.push(String(chunk));
        done();
      },
    });
    ctx = memberApp(database, undefined, { logger: createLogger({ logLevel: 'trace', nodeEnv: 'test' }, sink) });
    const agent = await guestWithBag([{ variantId: v.jerseyM, qty: 1 }]);
    await agent.post('/v1/orders').set(idem()).send(guestOrder(address)).expect(201);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join('\n')).not.toContain('12345678');
  });
});

describe('POST /v1/orders — member', () => {
  it('uses a saved address and the member discount the bag showed', async () => {
    const token = ctx.fake.token({ uid: 'order-silver', phone: '+85512000222' });
    await request(ctx.app).post('/v1/auth/session').set(bearer(token)).expect(200);
    await q("insert into loyalty_accounts (user_id, tier) select id, 'silver' from users where firebase_uid = 'order-silver'");
    const { label: _label, ...rest } = { label: 'Home', ...address };
    const saved = await request(ctx.app).post('/v1/me/addresses').set(bearer(token)).send({ label: 'Home', ...rest }).expect(201);
    await request(ctx.app).post('/v1/cart/items').set(bearer(token)).send({ variantId: v.boot, qty: 1 }).expect(200);
    const cart = await request(ctx.app).get('/v1/cart').set(bearer(token)).expect(200);

    const body = guestOrder(address, { address: undefined, addressId: saved.body.address.id });
    const res = await request(ctx.app).post('/v1/orders').set(bearer(token)).set(idem()).send(body).expect(201);
    expect(res.body.order.pricing.discountCents).toBe(cart.body.cart.pricing.discounts.reduce((s: number, d: { amountCents: number }) => s + d.amountCents, 0));
    expect(res.body.order.pricing.totalCents).toBe(cart.body.cart.pricing.totalCents);
    expect(res.body.orderAccessToken).toBeNull();
    expect((await q('select user_id from orders')).rows[0].user_id).toBeTruthy();
  });

  it("can't use another member's address", async () => {
    const owner = ctx.fake.token({ uid: 'addr-owner', phone: '+85512000333' });
    await request(ctx.app).post('/v1/auth/session').set(bearer(owner)).expect(200);
    const saved = await request(ctx.app).post('/v1/me/addresses').set(bearer(owner)).send({ label: 'Home', ...address }).expect(201);
    const thief = ctx.fake.token({ uid: 'addr-thief', phone: '+85512000444' });
    await request(ctx.app).post('/v1/cart/items').set(bearer(thief)).send({ variantId: v.jerseyM, qty: 1 }).expect(200);
    const body = guestOrder(address, { address: undefined, addressId: saved.body.address.id });
    await request(ctx.app).post('/v1/orders').set(bearer(thief)).set(idem()).send(body).expect(404);
  });
});

it('recovers a committed guest order only for the original bag without another purchase', async () => {
  const agent = await guestWithBag([{ variantId: v.jerseyM, qty: 1 }]);
  const headers = idem();
  const placed = await agent.post('/v1/orders').set(headers).send(guestOrder(address)).expect(201);
  const path = '/v1/checkout/recover';
  await agent.post(path).set(headers).expect(200, {
    status: 'placed', number: placed.body.order.number, orderAccessToken: placed.body.orderAccessToken,
  });
  await request(ctx.app).post(path).set(headers).expect(200, { status: 'missing' });
  await agent.post(path).set(idem()).expect(200, { status: 'missing' });
  expect((await q('select count(*)::int as n from orders')).rows[0].n).toBe(1);
});

it('recovers the original guest purchase after cart merge for the member who signed in', async () => {
  const agent = await guestWithBag([{ variantId: v.jerseyM, qty: 1 }]);
  const headers = idem();
  const placed = await agent.post('/v1/orders').set(headers).send(guestOrder(address)).expect(201);
  const member = ctx.fake.token({ uid: 'recover-member', phone: '+85512000666' });
  const other = ctx.fake.token({ uid: 'recover-other', phone: '+85512000667' });
  await agent.post('/v1/auth/session').set(bearer(member)).expect(200);
  const recover = () => agent.post('/v1/checkout/recover').set(headers);
  await recover().set(bearer(member)).expect(200, {
    status: 'placed', number: placed.body.order.number, orderAccessToken: placed.body.orderAccessToken,
  });
  await recover().set(bearer(other)).expect(200, { status: 'missing' });
  await recover().expect(200, { status: 'missing' });
  expect((await q('select count(*)::int as n from orders')).rows[0].n).toBe(1);
});

it('waits for a live claim and releases a checkout abandoned during a restart', async () => {
  const agent = await guestWithBag([{ variantId: v.jerseyM, qty: 1 }]);
  const headers = idem();
  const key = headers['Idempotency-Key'];
  await q("insert into idempotency_keys(scope, key, request_hash) select 'guest:' || guest_token, $1, 'pending' from carts where guest_token is not null", [key]);
  const recover = () => agent.post('/v1/checkout/recover').set(headers);
  await recover().send({ extra: true }).expect(400);
  await recover().expect(200, { status: 'processing' });
  await q("update idempotency_keys set created_at = now() - interval '2 minutes' where key = $1", [key]);
  await recover().expect(200, { status: 'missing' });
  expect((await q('select count(*)::int as n from orders')).rows[0].n).toBe(0);
});

it('rejects stale quotes without ordering, then accepts the reviewed price exactly once', async () => {
  const agent = await guestWithBag([{ variantId: v.jerseyM, qty: 1 }]);
  const quote = () => agent.post('/v1/checkout/quote').send({ fulfillment: 'delivery', provinceCode: '12', shippingMethodId: 'pp_rider' }).expect(200);
  const first = (await quote()).body;
  const submit = (version: string, creditCents = 0, key = idem()) =>
    agent.post('/v1/orders').set(key).send(guestOrder(address, { confirmedQuote: { version, creditCents } }));
  await submit(first.quoteVersion, 1).expect(409);
  await agent.put('/v1/cart/promo').send({ code: 'CASTLE10' }).expect(200);
  const stale = await submit(first.quoteVersion).expect(409);
  expect(stale.body.error.code).toBe('quote_changed');
  expect((await q('select id from orders')).rowCount).toBe(0);
  const reviewed = (await quote()).body;
  expect(reviewed.cart.lines).toHaveLength(1);
  expect(reviewed.cart.pricing.totalCents).not.toBe(first.cart.pricing.totalCents);
  const key = idem();
  const placed = await submit(reviewed.quoteVersion, 0, key).expect(201);
  expect(placed.body.order.pricing.totalCents).toBe(reviewed.cart.pricing.totalCents);
  await submit(reviewed.quoteVersion, 0, key).expect(201);
  expect((await q('select id from orders')).rowCount).toBe(1);
});

it('rechecks tier eligibility when an order is placed and never spends an ineligible code', async () => {
  await q(`insert into promotions (code, name, type, value, scope) values ('SILVER25', 'Silver', 'percent', 25, '{"tier":"silver"}')`);
  const token = ctx.fake.token({ uid: 'offer-member', phone: '+85512000239' });
  await request(ctx.app).post('/v1/auth/session').set(bearer(token)).expect(200);
  await q("insert into loyalty_accounts (user_id, tier) select id, 'silver' from users where firebase_uid = 'offer-member'");
  await request(ctx.app).post('/v1/cart/items').set(bearer(token)).send({ variantId: v.boot, qty: 1 }).expect(200);
  const cart = await request(ctx.app).put('/v1/cart/promo').set(bearer(token)).send({ code: 'SILVER25' }).expect(200);
  expect(cart.body.cart.pricing.promo.applied).toBe(true);
  await q("update loyalty_accounts set tier = 'bronze' where user_id = (select id from users where firebase_uid = 'offer-member')");
  const placed = await request(ctx.app).post('/v1/orders').set(bearer(token)).set(idem()).send(guestOrder(address)).expect(201);
  expect(placed.body.order.pricing.discounts).not.toContainEqual(expect.objectContaining({ kind: 'promo' }));
  expect((await q("select used_count from promotions where code = 'SILVER25'")).rows[0].used_count).toBe(0);
});
