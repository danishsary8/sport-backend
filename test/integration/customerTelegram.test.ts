import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Database } from '../../src/db/client.js';
import { linkCode, orderFromCode, webhookSecret, type TelegramBot } from '../../src/modules/notifications/customerTelegram.js';
import { signOrderToken } from '../../src/modules/checkout/orderToken.js';
import { testConfig } from '../helpers/testConfig.js';
import { memberApp } from '../helpers/app.js';
import { withCatalog } from '../helpers/catalog.js';
import { closeTestDb, testDb } from '../helpers/db.js';

let database: Database;
const q = (text: string, values: unknown[] = []) => database.pool.query(text, values);
const sent: { chatId: string; text: string }[] = [];
const bot: TelegramBot = {
  username: async () => 'SportHeavenBot',
  send: async (chatId, text) => void sent.push({ chatId, text }),
  setWebhook: async () => {},
};
const NUMBER = 'SC-2611-TGLNK';

beforeAll(async () => {
  database = await testDb();
  await withCatalog(database);
  await q('delete from orders where number = $1', [NUMBER]);
  await q(
    `insert into orders (number, contact_name, contact_phone_e164, contact_channel, fulfillment, status, payment_method,
       merchandise_cents, discount_cents, shipping_cents, total_cents, khr_rate, total_khr, pricing)
     values ($1, 'Dara', '+85512345678', 'phone', 'delivery', 'confirmed', 'aba_khqr', 5000, 0, 200, 5200, 4100, 213200, '{}')`,
    [NUMBER],
  );
});
afterAll(async () => {
  await q('delete from orders where number = $1', [NUMBER]);
  await closeTestDb();
});

describe('customer order updates on Telegram', () => {
  it('signs start codes so nobody can follow another order', () => {
    const code = linkCode(NUMBER, 'secret-a');
    expect(code.length).toBeLessThanOrEqual(64);
    expect(code).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(orderFromCode(code, 'secret-a')).toBe(NUMBER);
    expect(orderFromCode(code, 'secret-b')).toBeNull();
    expect(orderFromCode(code.replace('TGLNK', 'TGLNX'), 'secret-a')).toBeNull();
  });

  it('gives the order page a link to the bot, and links the chat when the customer taps Start', async () => {
    const ctx = memberApp(database, undefined, { telegramBot: bot });
    const secret = testConfig().cookieSecret;
    const token = signOrderToken(NUMBER, secret, new Date());
    expect((await request(ctx.app).get(`/v1/orders/${NUMBER}/telegram`)).status).toBe(404);
    const link = await request(ctx.app).get(`/v1/orders/${NUMBER}/telegram`).set('x-order-token', token);
    expect(link.body).toEqual({ available: true, url: `https://t.me/SportHeavenBot?start=${linkCode(NUMBER, secret)}`, linked: false });

    // Without the secret header Telegram's call is refused.
    expect((await request(ctx.app).post('/v1/webhooks/telegram').send({ message: { text: '/start x', chat: { id: 1 } } })).status).toBe(401);
    const hook = await request(ctx.app)
      .post('/v1/webhooks/telegram')
      .set('x-telegram-bot-api-secret-token', webhookSecret(secret))
      .send({ message: { text: `/start ${linkCode(NUMBER, secret)}`, chat: { id: 4242 } } });
    expect(hook.status).toBe(200);
    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0]).toEqual({ chatId: '4242', text: expect.stringContaining(`updates for order ${NUMBER}`) });
    expect((await q('select telegram_chat_id from orders where number = $1', [NUMBER])).rows[0].telegram_chat_id).toBe('4242');
    expect((await request(ctx.app).get(`/v1/orders/${NUMBER}/telegram`).set('x-order-token', token)).body.linked).toBe(true);

    // A made-up code links nothing.
    await request(ctx.app).post('/v1/webhooks/telegram').set('x-telegram-bot-api-secret-token', webhookSecret(secret)).send({ message: { text: '/start SC-2611-AAAAA_0123456789abcdef', chat: { id: 9 } } });
    await expect.poll(() => sent.length).toBe(2);
    expect(sent[1]!.text).toContain('open your order on the Sport Heaven website');
  });

  it('tells the chat that had the updates when the order is linked to another chat', async () => {
    const ctx = memberApp(database, undefined, { telegramBot: bot });
    const secret = testConfig().cookieSecret;
    const start = (chat: number) =>
      request(ctx.app).post('/v1/webhooks/telegram').set('x-telegram-bot-api-secret-token', webhookSecret(secret)).send({ message: { text: `/start ${linkCode(NUMBER, secret)}`, chat: { id: chat } } }).expect(200);
    await q('update orders set telegram_chat_id = $2 where number = $1', [NUMBER, '4242']);
    sent.length = 0;

    // The same chat tapping Start again changes nothing and warns nobody.
    await start(4242);
    await expect.poll(() => sent.length).toBe(1);
    expect(sent.map((m) => m.chatId)).toEqual(['4242']);

    await start(5151);
    await expect.poll(() => sent.length).toBe(3);
    expect((await q('select telegram_chat_id from orders where number = $1', [NUMBER])).rows[0].telegram_chat_id).toBe('5151');
    const warning = sent.find((m) => m.chatId === '4242' && m !== sent[0]);
    expect(warning?.text).toContain(`Updates for order ${NUMBER} now go to another Telegram account`);
  });

  it('says Telegram is not available when the shop has no bot', async () => {
    const ctx = memberApp(database);
    const token = signOrderToken(NUMBER, testConfig().cookieSecret, new Date());
    expect((await request(ctx.app).get(`/v1/orders/${NUMBER}/telegram`).set('x-order-token', token)).body).toEqual({ available: false, url: null, linked: false });
  });
});
