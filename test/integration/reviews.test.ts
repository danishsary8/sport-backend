import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Database } from '../../src/db/client.js';
import { reviewerName } from '../../src/modules/reviews/router.js';
import { bearer, memberApp } from '../helpers/app.js';
import { setProductStock, withCatalog } from '../helpers/catalog.js';
import { BOOT, JERSEY, payOrder, phnomPenhAddress, placeGuestOrder, variantId } from '../helpers/checkout.js';
import { closeTestDb, testDb } from '../helpers/db.js';

let database: Database;
let ctx: ReturnType<typeof memberApp>;
let buyer: string;
let stranger: string;
let staff: string;
const q = (text: string, values: unknown[] = []) => database.pool.query(text, values);

beforeAll(async () => {
  database = await testDb();
  await withCatalog(database);
  ctx = memberApp(database);
  buyer = ctx.fake.token({ uid: 'rev-buyer', phone: '+85512345678' });
  stranger = ctx.fake.token({ uid: 'rev-stranger', phone: '+85511180009' });
  staff = ctx.fake.token({ uid: 'rev-staff', phone: '+85511180002' });
  for (const t of [buyer, stranger, staff]) await request(ctx.app).post('/v1/auth/session').set(bearer(t));
  await q("update users set role = 'staff' where firebase_uid = 'rev-staff'");
  await q("update users set full_name = 'Sok Dara Chan' where firebase_uid = 'rev-buyer'");
  await setProductStock(database, JERSEY, 20);
  // A paid guest order with the buyer's phone (012 345 678) counts as theirs.
  const { body } = await placeGuestOrder(ctx.app, await phnomPenhAddress(database), { variantId: await variantId(database, JERSEY), qty: 1 });
  await payOrder(ctx.app, body.payment!.tranId);
});
afterAll(async () => {
  await q('delete from product_reviews');
  await closeTestDb();
});

describe('reviewerName', () => {
  it('shows first name and last initial only', () => {
    expect(reviewerName('Sok Dara Chan')).toBe('Sok C.');
    expect(reviewerName('Vanna')).toBe('Vanna');
    expect(reviewerName(null)).toBe('Customer');
  });
});

describe('product reviews', () => {
  it('lets only buyers review, waits for staff, then shows it with a summary and reply', async () => {
    const review = { rating: 4, title: 'Great fit', body: 'Fits true to size and the fabric feels premium.' };
    expect((await request(ctx.app).get(`/v1/me/reviews/${JERSEY}`).set(bearer(stranger)).expect(200)).body.canReview).toBe(false);
    expect((await request(ctx.app).put(`/v1/me/reviews/${JERSEY}`).set(bearer(stranger)).send(review)).status).toBe(403);
    expect((await request(ctx.app).put(`/v1/me/reviews/${BOOT}`).set(bearer(buyer)).send(review)).status).toBe(403);
    expect((await request(ctx.app).put(`/v1/me/reviews/${JERSEY}`).set(bearer(buyer)).send({ ...review, rating: 6 })).status).toBe(400);

    const mine = await request(ctx.app).put(`/v1/me/reviews/${JERSEY}`).set(bearer(buyer)).send(review).expect(200);
    expect(mine.body.review.status).toBe('pending');
    expect((await request(ctx.app).get(`/v1/catalog/products/${JERSEY}/reviews`).expect(200)).body.summary.count).toBe(0);

    const list = await request(ctx.app).get('/v1/admin/reviews?status=pending').set(bearer(staff)).expect(200);
    expect(list.body.pending).toBe(1);
    const id = list.body.reviews[0].id as string;
    expect(list.body.reviews[0]).toMatchObject({ rating: 4, customer: 'Sok Dara Chan' });
    await request(ctx.app).patch(`/v1/admin/reviews/${id}`).set(bearer(staff)).send({ status: 'published', reply: 'Thank you!' }).expect(200);

    const pub = await request(ctx.app).get(`/v1/catalog/products/${JERSEY}/reviews`).expect(200);
    expect(pub.body.summary).toMatchObject({ average: 4, count: 1 });
    expect(pub.body.summary.distribution.find((d: { stars: number }) => d.stars === 4).count).toBe(1);
    expect(pub.body.reviews[0]).toMatchObject({ author: 'Sok C.', reply: 'Thank you!', title: 'Great fit' });
    expect(pub.body.reviews[0].size).toBeTruthy();
    expect(JSON.stringify(pub.body)).not.toContain('+855');
    const detail = await request(ctx.app).get(`/v1/catalog/products/${JERSEY}`).expect(200);
    expect(detail.body.product.rating).toEqual({ average: 4, count: 1 });

    // Editing sends it back for checking.
    await request(ctx.app).put(`/v1/me/reviews/${JERSEY}`).set(bearer(buyer)).send({ ...review, rating: 5 }).expect(200);
    expect((await request(ctx.app).get(`/v1/catalog/products/${JERSEY}/reviews`)).body.summary.count).toBe(0);
    const own = await request(ctx.app).get(`/v1/me/reviews/${JERSEY}`).set(bearer(buyer)).expect(200);
    expect(own.body).toMatchObject({ canReview: true, review: { rating: 5, status: 'pending' } });

    expect((await request(ctx.app).get('/v1/admin/reviews').set(bearer(buyer))).status).toBe(403);
    expect((await request(ctx.app).delete(`/v1/admin/reviews/${id}`).set(bearer(staff))).status).toBe(403);
  });
});
