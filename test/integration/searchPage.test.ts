import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Database } from '../../src/db/client.js';
import { memberApp } from '../helpers/app.js';
import { withCatalog } from '../helpers/catalog.js';
import { closeTestDb, testDb } from '../helpers/db.js';

let database: Database;
let ctx: ReturnType<typeof memberApp>;
beforeAll(async () => {
  database = await testDb();
  await withCatalog(database);
  ctx = memberApp(database);
});
afterAll(closeTestDb);

describe('GET /v1/search', () => {
  it('returns listing-shaped results for a query, filterable like the listing', async () => {
    const all = await request(ctx.app).get('/v1/search?q=nike').expect(200);
    expect(all.body.total).toBeGreaterThan(0);
    expect(all.body.products[0]).toHaveProperty('slug');
    expect(all.headers['cache-control']).toContain('public');
    const boots = await request(ctx.app).get('/v1/search?q=nike&category=boots').expect(200);
    expect(boots.body.total).toBeLessThanOrEqual(all.body.total);
    expect(boots.body.products.every((p: { category: string }) => p.category === 'boots')).toBe(true);
  });

  it('needs at least 2 characters', async () => {
    await request(ctx.app).get('/v1/search?q=n').expect(400);
    await request(ctx.app).get('/v1/search').expect(400);
  });
});

describe('Khmer catalog discovery', () => {
  it('combines category and brand in either language and order', async () => {
    const search = (q: string) => request(ctx.app).get('/v1/search').query({ q }).expect(200);
    const km = await search('ស្បែកជើងបាល់ទាត់ ណៃគី');
    const en = await search('Nike boots');
    expect(km.body.products.length).toBeGreaterThan(0);
    expect(km.body.products).toEqual(en.body.products);
    expect((await search('ស្បែកជើង\u200bណៃគី')).body.products).toEqual(en.body.products);
    for (const p of km.body.products) {
      expect(p.category).toBe('boots');
      expect(p.brand.slug).toBe('nike');
    }
    const suggested = await request(ctx.app).get('/v1/search/suggest').query({ q: 'Nike ស្បែកជើង' }).expect(200);
    expect(suggested.body.products.length).toBeGreaterThan(0);
    for (const p of suggested.body.products) expect(p.slug).toContain('nike');
  });

  it('recognizes Khmer model numbers and ignores invisible separators', async () => {
    const query = (q: string) => request(ctx.app).get('/v1/search/suggest').query({ q }).expect(200);
    const f50 = await query('F50');
    expect(f50.body.products.length).toBeGreaterThan(0);
    expect((await query('F\u200b៥០')).body).toEqual(f50.body);
    expect((await query('\u200b\u200b')).body.products).toEqual([]);
  });
});
