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
let saved: unknown[] = [];

beforeAll(async () => {
  database = await testDb();
  await withCatalog(database);
  saved = (await q('select * from home_sections')).rows;
  ctx = memberApp(database);
  admin = ctx.fake.token({ uid: 'home-admin', phone: '+85511120001' });
  staff = ctx.fake.token({ uid: 'home-staff', phone: '+85511120002' });
  for (const t of [admin, staff]) await request(ctx.app).post('/v1/auth/session').set(bearer(t));
  await q("update users set role = 'admin' where firebase_uid = 'home-admin'");
  await q("update users set role = 'staff' where firebase_uid = 'home-staff'");
});
afterAll(async () => {
  await q('delete from home_sections');
  for (const s of saved as Record<string, unknown>[]) {
    await q('insert into home_sections (id, type, payload, sort, active, starts_at, ends_at) values ($1,$2,$3,$4,$5,$6,$7)', [s.id, s.type, s.payload, s.sort, s.active, s.starts_at, s.ends_at]);
  }
  await q("delete from collections where slug like 'test-%'");
  await closeTestDb();
});

const api = (method: 'get' | 'post' | 'patch' | 'put' | 'delete', path: string, token: string, body?: object) => {
  const r = request(ctx.app)[method](`/v1/admin${path}`).set(bearer(token));
  return body ? r.send(body) : r;
};
const live = async () => (await request(ctx.app).get('/v1/catalog/home')).body as { sections: { id: string; type: string; payload: Record<string, unknown> }[] };

describe('admin home editor', () => {
  it('is for admins only', async () => {
    expect((await api('get', '/home', staff)).status).toBe(403);
    expect((await request(ctx.app).get('/v1/admin/home')).status).toBe(401);
  });

  it('lists sections and picker options', async () => {
    const r = await api('get', '/home', admin).expect(200);
    expect(Array.isArray(r.body.sections)).toBe(true);
    expect(r.body.options).toHaveProperty('categories');
    expect(r.body.options).toHaveProperty('brands');
    expect(r.body.options).toHaveProperty('collections');
  });

  it('adds, edits, hides, schedules, reorders and removes a section; the shop follows', async () => {
    const created = await api('post', '/home/sections', admin, {
      type: 'category_grid',
      payload: { title: { en: 'Test grid' }, categories: ['boots'] },
    }).expect(201);
    const sid = created.body.id as string;
    expect((await live()).sections.at(-1)?.id).toBe(sid);

    await api('patch', `/home/sections/${sid}`, admin, { payload: { title: { en: 'Renamed', km: 'ឈ្មោះ' }, categories: ['boots', 'jerseys'] } }).expect(200);
    expect((await live()).sections.find((s) => s.id === sid)?.payload.title).toBe('Renamed');

    await api('patch', `/home/sections/${sid}`, admin, { active: false }).expect(200);
    expect((await live()).sections.some((s) => s.id === sid)).toBe(false);

    const future = new Date(Date.now() + 86_400_000).toISOString();
    await api('patch', `/home/sections/${sid}`, admin, { active: true, startsAt: future }).expect(200);
    expect((await live()).sections.some((s) => s.id === sid)).toBe(false);
    await api('patch', `/home/sections/${sid}`, admin, { startsAt: null }).expect(200);

    const all = (await api('get', '/home', admin)).body.sections as { id: string }[];
    const ids = [sid, ...all.map((s) => s.id).filter((i) => i !== sid)];
    await api('put', '/home/order', admin, { ids }).expect(200);
    expect((await live()).sections[0]?.id).toBe(sid);
    expect((await api('put', '/home/order', admin, { ids: [...ids.slice(1), '00000000-0000-4000-8000-000000000000'] })).status).toBe(409);

    await api('delete', `/home/sections/${sid}`, admin).expect(204);
    expect((await api('delete', `/home/sections/${sid}`, admin)).status).toBe(404);
  });

  it('rejects bad payloads, bad windows and unknown types', async () => {
    expect((await api('post', '/home/sections', admin, { type: 'hero', payload: { title: { en: '' } } })).status).toBe(400);
    expect((await api('post', '/home/sections', admin, { type: 'popup', payload: {} })).status).toBe(400);
    expect((await api('post', '/home/sections', admin, { type: 'product_rail', payload: { title: { en: 'X' }, query: { colour: 'red' } } })).status).toBe(400);
    expect((await api('post', '/home/sections', admin, { type: 'hero', payload: { title: { en: 'X' }, link: { brand: 'nike', category: 'boots' } } })).status).toBe(400);
    const r = await api('post', '/home/sections', admin, {
      type: 'brand_row',
      payload: { title: { en: 'X' }, brands: ['nike'] },
      startsAt: '2027-01-02T00:00:00Z',
      endsAt: '2027-01-01T00:00:00Z',
    });
    expect(r.status).toBe(400);
    expect(r.body.error.details[0].path).toBe('endsAt');
  });
});

describe('admin collections', () => {
  it('creates, edits and guards collections, and rails can use them', async () => {
    expect((await api('get', '/collections', staff)).status).toBe(403);
    const c = await api('post', '/collections', admin, { slug: 'test-boots', name: { en: 'Test boots' }, rule: { category: 'boots' } }).expect(201);
    expect((await api('post', '/collections', admin, { slug: 'test-boots', name: { en: 'Again' } })).status).toBe(409);
    expect((await api('post', '/collections', admin, { slug: 'Bad Slug', name: { en: 'X' } })).status).toBe(400);
    await api('patch', `/collections/${c.body.id}`, admin, { name: { en: 'Boots edit' }, active: false }).expect(200);
    const list = (await api('get', '/collections', admin).expect(200)).body.collections as { slug: string; active: boolean }[];
    expect(list.find((x) => x.slug === 'test-boots')?.active).toBe(false);
    expect((await request(ctx.app).get('/v1/catalog/collections/test-boots')).status).toBe(404);
  });
});
