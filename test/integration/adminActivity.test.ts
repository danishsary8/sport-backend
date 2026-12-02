import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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
  admin = ctx.fake.token({ uid: 'act-admin', phone: '+85511160001' });
  staff = ctx.fake.token({ uid: 'act-staff', phone: '+85511160002' });
  for (const t of [admin, staff]) await request(ctx.app).post('/v1/auth/session').set(bearer(t));
  await q("update users set role = 'admin' where firebase_uid = 'act-admin'");
  await q("update users set role = 'staff' where firebase_uid = 'act-staff'");
  await q('delete from audit_log');
});
afterAll(async () => {
  await q("delete from collections where slug = 'act-col'");
  await closeTestDb();
});

const entries = async (query = '') => {
  // The entry is written when the response finishes; give it a moment.
  await vi.waitFor(async () => expect((await q('select count(*)::int as n from audit_log')).rows[0].n).toBeGreaterThan(0));
  return (await request(ctx.app).get(`/v1/admin/activity${query}`).set(bearer(admin)).expect(200)).body;
};

describe('admin activity log', () => {
  it('records admin changes (and failures) with who did them, and is admin-only to read', async () => {
    await request(ctx.app).post('/v1/admin/collections').set(bearer(admin)).send({ slug: 'act-col', name: { en: 'Act' } }).expect(201);
    await request(ctx.app).post('/v1/admin/collections').set(bearer(staff)).send({ slug: 'nope', name: { en: 'X' } }).expect(403);
    await request(ctx.app).get('/v1/admin/collections').set(bearer(admin)).expect(200);

    const body = await vi.waitFor(async () => {
      const b = await entries();
      expect(b.total).toBe(2);
      return b;
    });
    const [denied, created] = body.entries;
    expect(created).toMatchObject({ method: 'POST', path: '/v1/admin/collections', status: 201, actor: '+85511160001', actorRole: 'admin' });
    expect(created.body).toMatchObject({ slug: 'act-col' });
    expect(denied).toMatchObject({ status: 403, actorRole: 'staff' });
    expect(body.areas).toContain('collections');

    expect((await entries('?failed=true')).total).toBe(1);
    expect((await entries(`?actor=${created.actorId}`)).total).toBe(1);
    expect((await entries('?area=products')).total).toBe(0);
    expect((await request(ctx.app).get('/v1/admin/activity').set(bearer(staff))).status).toBe(403);
  });
});
