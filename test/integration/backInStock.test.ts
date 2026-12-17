import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '../../src/db/client.js';
import { checkBackInStock } from '../../src/jobs/backInStock.js';
import { alertCode, alertFromCode, webhookSecret, type TelegramBot } from '../../src/modules/notifications/customerTelegram.js';
import { render } from '../../src/modules/notifications/templates.js';
import { memberApp } from '../helpers/app.js';
import { setProductStock, withCatalog } from '../helpers/catalog.js';
import { BOOT, variantId } from '../helpers/checkout.js';
import { closeTestDb, testDb } from '../helpers/db.js';
import { testConfig } from '../helpers/testConfig.js';

let database: Database;
let variant: string;
const q = (text: string, values: unknown[] = []) => database.pool.query(text, values);
const sent: { chatId: string; text: string }[] = [];
const bot: TelegramBot = { username: async () => 'SportHeavenBot', send: async (chatId, text) => void sent.push({ chatId, text }), setWebhook: async () => {} };
const secret = testConfig().cookieSecret;

beforeAll(async () => {
  database = await testDb();
  await withCatalog(database);
  variant = await variantId(database, BOOT);
});
afterAll(closeTestDb);
beforeEach(async () => {
  sent.length = 0;
  await q('delete from stock_alerts');
  await q("delete from notification_outbox where template = 'back_in_stock'");
  await q('update stock set on_hand = 0, reserved = 0 where variant_id = $1', [variant]);
});

const startBot = (app: ReturnType<typeof memberApp>['app'], code: string, chat: number) =>
  request(app).post('/v1/webhooks/telegram').set('x-telegram-bot-api-secret-token', webhookSecret(secret)).send({ message: { text: `/start ${code}`, chat: { id: chat } } });

describe('back-in-stock alerts on Telegram', () => {
  it('signs alert codes that fit Telegram and cannot be forged', () => {
    const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
    const code = alertCode(id, secret);
    expect(code.length).toBeLessThanOrEqual(64);
    expect(alertFromCode(code, secret)).toBe(id);
    expect(alertFromCode(code, 'other-secret')).toBeNull();
  });

  it('says it is not available without a bot', async () => {
    const ctx = memberApp(database);
    expect((await request(ctx.app).post(`/v1/catalog/variants/${variant}/alert`).expect(200)).body).toEqual({ available: false, url: null });
  });

  it('links a chat, sends one message when the size is back, and never twice', async () => {
    const ctx = memberApp(database, undefined, { telegramBot: bot });
    const made = await request(ctx.app).post(`/v1/catalog/variants/${variant}/alert`).expect(201);
    expect(made.body.url).toMatch(/^https:\/\/t\.me\/SportHeavenBot\?start=a_[0-9a-f]{32}_/);
    const code = new URL(made.body.url).searchParams.get('start')!;

    await startBot(ctx.app, code, 777).expect(200);
    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0]!.text).toMatch(/We'll message you here when .+ is back in stock/);

    // Asking again for the same size from the same chat doesn't make a second alert.
    const again = new URL((await request(ctx.app).post(`/v1/catalog/variants/${variant}/alert`).expect(201)).body.url).searchParams.get('start')!;
    await startBot(ctx.app, again, 777).expect(200);
    await expect.poll(() => sent.length).toBe(2);
    expect(sent[1]!.text).toContain('already on the list');

    expect(await checkBackInStock(database.db, 'https://shop.test')).toBe(0);
    await setProductStock(database, BOOT, 5);
    expect(await checkBackInStock(database.db, 'https://shop.test')).toBe(1);
    const msg = (await q("select recipient, payload from notification_outbox where template = 'back_in_stock'")).rows;
    expect(msg).toHaveLength(1);
    expect(msg[0].recipient).toBe('777');
    expect(render('back_in_stock', msg[0].payload, 'telegram', 'customer').text).toMatch(/is back in stock\.\nGrab it before it goes again: https:\/\/shop\.test\/p\//);
    expect(await checkBackInStock(database.db, 'https://shop.test')).toBe(0);
  });

  it('queues at most 200 alerts at a time and skips expired subscriptions', async () => {
    await q("insert into stock_alerts (variant_id, chat_id, created_at) values ($1, 'old', now() - interval '91 days')", [variant]);
    await q('insert into stock_alerts (variant_id, chat_id) select $1, i::text from generate_series(1,201) i', [variant]);
    await setProductStock(database, BOOT, 5);
    expect(await checkBackInStock(database.db, undefined)).toBe(200);
    expect(await checkBackInStock(database.db, undefined)).toBe(1);
    expect(await checkBackInStock(database.db, undefined)).toBe(0);
    const messages = await q("select recipient from notification_outbox where template = 'back_in_stock'");
    expect(messages.rows).toHaveLength(201);
    expect(new Set(messages.rows.map((m) => m.recipient))).toEqual(new Set(Array.from({ length: 201 }, (_, i) => String(i + 1))));
    expect((await q('select id from stock_alerts where notified_at is null')).rows).toHaveLength(0);
  });

  it('refuses an unknown size', async () => {
    const ctx = memberApp(database, undefined, { telegramBot: bot });
    expect((await request(ctx.app).post('/v1/catalog/variants/00000000-0000-4000-8000-000000000000/alert')).status).toBe(404);
  });
});
