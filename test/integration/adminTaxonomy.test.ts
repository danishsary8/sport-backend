import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Database } from '../../src/db/client.js';
import { bearer, memberApp } from '../helpers/app.js';
import { withCatalog } from '../helpers/catalog.js';
import { closeTestDb, testDb } from '../helpers/db.js';

let database: Database;
let ctx: ReturnType<typeof memberApp>;
let admin: string;
let staff: string;
const q = (text: string, values: unknown[] = []) => database.pool.query(text, values);

beforeAll(async () => {
  database = await testDb();
  await withCatalog(database);
  ctx = memberApp(database);
  admin = ctx.fake.token({ uid: 'tax-admin', phone: '+85511130001' });
  staff = ctx.fake.token({ uid: 'tax-staff', phone: '+85511130002' });
  for (const t of [admin, staff]) await request(ctx.app).post('/v1/auth/session').set(bearer(t));
  await q("update users set role = 'admin' where firebase_uid = 'tax-admin'");
  await q("update users set role = 'staff' where firebase_uid = 'tax-staff'");
});
afterAll(async () => {
  await q("delete from home_sections where payload->>'marker' = 'tax-test' or payload::text like '%tx-%'");
  await q("delete from collections where slug like 'tx-%'");
  await q("delete from categories where slug like 'tx-%'");
  await q("delete from brands where slug like 'tx-%'");
  await closeTestDb();
});

const api = (method: 'get' | 'post' | 'patch' | 'put' | 'delete', path: string, token = admin, body?: object) => {
  const r = request(ctx.app)[method](`/v1/admin${path}`).set(bearer(token));
  return body ? r.send(body) : r;
};

describe('admin brands and categories', () => {
  it('is for admins only and lists counts', async () => {
    expect((await api('get', '/taxonomy', staff)).status).toBe(403);
    const r = await api('get', '/taxonomy').expect(200);
    expect(r.body.brands.length).toBeGreaterThan(0);
    expect(r.body.brands.some((b: { products: number }) => b.products > 0)).toBe(true);
    expect(r.body.categories[0]).toHaveProperty('children');
  });

  it('renames a brand and carries the new web address into home sections and collections', async () => {
    const b = (await api('post', '/brands', admin, { slug: 'tx-brand', name: 'TX' }).expect(201)).body.brand;
    const s = (await api('post', '/home/sections', admin, { type: 'brand_row', payload: { title: { en: 'tx-row' }, brands: ['tx-brand'] } }).expect(201)).body;
    await api('post', '/collections', admin, { slug: 'tx-col', name: { en: 'TX' }, rule: { brand: ['tx-brand'] } }).expect(201);

    await api('patch', `/brands/${b.id}`, admin, { slug: 'tx-brand-2', name: 'TX Two' }).expect(200);
    const sec = (await q('select payload from home_sections where id = $1', [s.id])).rows[0].payload;
    expect(sec.brands).toEqual(['tx-brand-2']);
    const col = (await q("select rule from collections where slug = 'tx-col'")).rows[0].rule;
    expect(col.brand).toEqual(['tx-brand-2']);

    const other = (await api('get', '/taxonomy')).body.brands.find((x: { slug: string }) => x.slug !== 'tx-brand-2');
    expect((await api('patch', `/brands/${b.id}`, admin, { slug: other.slug })).status).toBe(409);
    expect((await api('patch', `/brands/${b.id}`, admin, { logoPath: '../x' })).status).toBe(400);
  });

  it('deletes only unused brands and categories', async () => {
    const used = (await api('get', '/taxonomy')).body.brands.find((x: { products: number }) => x.products > 0);
    const r = await api('delete', `/brands/${used.id}`);
    expect(r.status).toBe(409);
    expect(r.body.error.message).toMatch(/Move them/);
    const b = (await api('post', '/brands', admin, { slug: 'tx-gone', name: 'Gone' }).expect(201)).body.brand;
    await api('delete', `/brands/${b.id}`).expect(204);
    expect((await api('delete', `/brands/${b.id}`)).status).toBe(404);

    const parent = (await api('post', '/categories', admin, { slug: 'tx-parent', name: { en: 'Parent' } }).expect(201)).body.category;
    const child = (await api('post', '/categories', admin, { slug: 'tx-child', name: { en: 'Child' }, parentSlug: 'tx-parent' }).expect(201)).body.category;
    expect((await api('delete', `/categories/${parent.id}`)).status).toBe(409);
    expect((await api('patch', `/categories/${parent.id}`, admin, { parentSlug: 'tx-child' })).status).toBe(400);
    await api('patch', `/categories/${child.id}`, admin, { parentSlug: null, name: { en: 'Kid', km: 'ក' } }).expect(200);
    await api('delete', `/categories/${parent.id}`).expect(204);
  });

  it('reorders the whole list and refuses a stale one', async () => {
    const list = (await api('get', '/taxonomy')).body.brands as { id: string }[];
    const ids = list.map((b) => b.id).reverse();
    await api('put', '/brands/order', admin, { ids }).expect(200);
    expect(((await api('get', '/taxonomy')).body.brands as { id: string }[]).map((b) => b.id)).toEqual(ids);
    expect((await api('put', '/brands/order', admin, { ids: ids.slice(1) })).status).toBe(409);
    const cats = (await api('get', '/taxonomy')).body.categories as { id: string }[];
    await api('put', '/categories/order', admin, { ids: cats.map((c) => c.id) }).expect(200);
  });
});
