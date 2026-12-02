import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Database } from '../../src/db/client.js';
import { bearer, memberApp } from '../helpers/app.js';
import { withCatalog } from '../helpers/catalog.js';
import { BOOT, JERSEY } from '../helpers/checkout.js';
import { closeTestDb, testDb } from '../helpers/db.js';

let database: Database;
let ctx: ReturnType<typeof memberApp>;
let admin: string;
let ids: string[];
let saved: { id: string; price_cents: number; compare_at_cents: number | null }[];
let savedProducts: { id: string; category_id: string; brand_id: string; flags: unknown }[];
const q = (text: string, values: unknown[] = []) => database.pool.query(text, values);

beforeAll(async () => {
  database = await testDb();
  await withCatalog(database);
  ctx = memberApp(database);
  admin = ctx.fake.token({ uid: 'bulk-admin', phone: '+85511190001' });
  await request(ctx.app).post('/v1/auth/session').set(bearer(admin));
  await q("update users set role = 'admin' where firebase_uid = 'bulk-admin'");
  ids = (await q('select id from products where slug = any($1) order by slug', [[BOOT, JERSEY]])).rows.map((r) => r.id as string);
  saved = (await q('select id, price_cents, compare_at_cents from variants where product_id = any($1)', [ids])).rows;
  savedProducts = (await q('select id, category_id, brand_id, flags from products where id = any($1)', [ids])).rows;
  await q("update variants set price_cents = 10000, compare_at_cents = null where product_id = any($1)", [ids]);
});
afterAll(async () => {
  for (const v of saved) await q('update variants set price_cents = $2, compare_at_cents = $3 where id = $1', [v.id, v.price_cents, v.compare_at_cents]);
  for (const p of savedProducts) await q('update products set category_id = $2, brand_id = $3, flags = $4 where id = $1', [p.id, p.category_id, p.brand_id, JSON.stringify(p.flags)]);
  await closeTestDb();
});

const bulk = (body: object) => request(ctx.app).post('/v1/admin/products/bulk').set(bearer(admin)).send(body);
const prices = async () => (await q('select distinct price_cents, compare_at_cents from variants where product_id = any($1)', [ids])).rows;

describe('bulk product changes', () => {
  it('runs a % sale from the original price (never stacking), then ends it', async () => {
    await bulk({ action: 'sale', ids, percent: 20 }).expect(200);
    expect(await prices()).toEqual([{ price_cents: 7990, compare_at_cents: 10000 }]);
    await bulk({ action: 'sale', ids, percent: 30 }).expect(200);
    expect(await prices()).toEqual([{ price_cents: 6990, compare_at_cents: 10000 }]);
    await bulk({ action: 'endSale', ids }).expect(200);
    expect(await prices()).toEqual([{ price_cents: 10000, compare_at_cents: null }]);
  });

  it('moves products, sets labels, and refuses unknown or missing items', async () => {
    const cat = (await q("select slug, id from categories where slug = 'balls'")).rows[0];
    await bulk({ action: 'category', ids, category: 'balls' }).expect(200);
    expect((await q('select distinct category_id from products where id = any($1)', [ids])).rows).toEqual([{ category_id: cat.id }]);
    await bulk({ action: 'flag', ids, flag: 'bestSeller', on: true }).expect(200);
    expect((await q("select bool_and((flags->>'bestSeller')::boolean) as ok from products where id = any($1)", [ids])).rows[0].ok).toBe(true);
    expect((await bulk({ action: 'category', ids, category: 'nope' })).status).toBe(400);
    expect((await bulk({ action: 'flag', ids: [...ids, '00000000-0000-4000-8000-000000000000'], flag: 'featured', on: true })).status).toBe(400);
    expect((await bulk({ action: 'sale', ids, percent: 95 })).status).toBe(400);
  });
});
