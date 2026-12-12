import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.js';
import type { Database } from '../../src/db/client.js';
import { createLogger } from '../../src/lib/logger.js';
import { closeTestDb, resetDb, testDb } from '../helpers/db.js';
import { fakeIdentity } from '../helpers/fakeIdentity.js';
import { testConfig } from '../helpers/testConfig.js';

let database: Database;
let fake: ReturnType<typeof fakeIdentity>;

beforeAll(async () => {
  database = await testDb();
});
afterAll(closeTestDb);
beforeEach(async () => {
  await resetDb(database);
  fake = fakeIdentity();
});

const cloudflareSaysHuman = vi.fn(async () => new Response(JSON.stringify({ success: true }), { status: 200 })) as unknown as typeof fetch;

function app({ turnstile = true, production = false } = {}) {
  return createApp({
    config: testConfig({ nodeEnv: production ? 'production' : 'test', turnstileSecretKey: turnstile ? 'turnstile-secret' : undefined }),
    logger: createLogger({ logLevel: 'fatal', nodeEnv: 'test' }),
    db: database,
    identity: fake.provider,
    bootstrapAdmins: { phones: [], emails: [] },
    rateLimit: { enabled: false },
    turnstileFetch: cloudflareSaysHuman,
  });
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const userCount = async () => Number((await database.pool.query<{ n: string }>('select count(*)::text as n from users')).rows[0]?.n);
const getPass = async (a: ReturnType<typeof app>) => (await request(a).post('/v1/auth/human').send({ token: 'widget-token' }).expect(200)).body.pass as string;

describe('human pass for new accounts (Turnstile on)', () => {
  it('hands out a pass when the check passes', async () => {
    const pass = await getPass(app());
    expect(typeof pass).toBe('string');
    expect(pass.length).toBeGreaterThan(20);
  });

  it('refuses to create an account without a pass, and creates nothing', async () => {
    const res = await request(app()).post('/v1/auth/session').set(bearer(fake.token({ uid: 'bot-1', phone: '+85512000001' }))).expect(403);
    expect(res.body.error.code).toBe('human_check_required');
    expect(await userCount()).toBe(0);
  });

  it('also refuses on routes open to guests, so a bot cannot sign up through them', async () => {
    const res = await request(app()).get('/v1/cart').set(bearer(fake.token({ uid: 'bot-2', phone: '+85512000002' }))).expect(403);
    expect(res.body.error.code).toBe('human_check_required');
    expect(await userCount()).toBe(0);
  });

  it('creates the account with a pass, and a pass works only once', async () => {
    const a = app();
    const pass = await getPass(a);
    const first = await request(a).post('/v1/auth/session').set(bearer(fake.token({ uid: 'human-1', phone: '+85512000003' }))).set('X-Human-Pass', pass).expect(200);
    expect(first.body.created).toBe(true);
    const reused = await request(a).post('/v1/auth/session').set(bearer(fake.token({ uid: 'bot-3', phone: '+85512000004' }))).set('X-Human-Pass', pass).expect(403);
    expect(reused.body.error.code).toBe('human_check_required');
    expect(await userCount()).toBe(1);
  });

  it('never asks a returning member for a pass', async () => {
    const a = app();
    const token = fake.token({ uid: 'human-2', phone: '+85512000005' });
    await request(a).post('/v1/auth/session').set(bearer(token)).set('X-Human-Pass', await getPass(a)).expect(200);
    const again = await request(a).post('/v1/auth/session').set(bearer(token)).expect(200);
    expect(again.body.created).toBe(false);
    await request(a).get('/v1/cart').set(bearer(token)).expect(200);
  });
});

describe('human pass (Turnstile off, local development)', () => {
  it('creates accounts without a pass', async () => {
    const a = app({ turnstile: false });
    const human = await request(a).post('/v1/auth/human').send({ token: 'x' }).expect(200);
    expect(human.body).toEqual({ ok: true, skipped: true });
    await request(a).post('/v1/auth/session').set(bearer(fake.token({ uid: 'dev-1', phone: '+85512000006' }))).expect(200);
    expect(await userCount()).toBe(1);
  });
});

it('keeps the shop available but blocks all signup paths if production loses its Turnstile secret', async () => {
  const configured = app({ production: true });
  const existing = bearer(fake.token({ uid: 'existing', phone: '+85512000001' }));
  await request(configured).post('/v1/auth/session').set(existing).set('X-Human-Pass', await getPass(configured)).expect(200);
  const pass = await getPass(configured);
  const a = app({ turnstile: false, production: true });
  await request(a).get('/ready').expect(200);
  await request(a).get('/health/signup').expect(503);
  await request(configured).get('/health/signup').expect(200);
  await request(a).get('/v1/catalog/menu').expect(200);
  await request(a).post('/v1/auth/session').set(existing).expect(200);
  await request(a).post('/v1/auth/human').send({ token: 'widget-token' }).expect(503);
  const newcomer = bearer(fake.token({ uid: 'new', phone: '+85512000002' }));
  await request(a).post('/v1/auth/session').set(newcomer).set('X-Human-Pass', pass).expect(503);
  await request(a).get('/v1/cart').set(newcomer).expect(503);
  expect(await userCount()).toBe(1);
});
