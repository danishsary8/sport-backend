import { createHmac, timingSafeEqual } from 'node:crypto';
import express, { Router } from 'express';
import { eq } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import { orders } from '../../db/schema/index.js';
import { findOrderForAccess } from '../orders/access.js';

/**
 * "Get updates on Telegram": the order page links to the shop's bot with a signed code
 * (t.me/<bot>?start=<code>). When the customer taps Start, Telegram calls our webhook with that code and their
 * chat id; the order remembers the chat, and payment and status messages go there too. Free: no SMS costs.
 */

export interface TelegramBot {
  /** The bot's @username (from getMe, cached), or null when Telegram cannot be reached. */
  username(): Promise<string | null>;
  send(chatId: string, text: string): Promise<void>;
  /** Points Telegram at our webhook (called once at startup). */
  setWebhook(url: string, secret: string): Promise<void>;
}

export function telegramBot(token: string, fetchImpl: typeof fetch = fetch): TelegramBot {
  const api = async <T>(method: string, body: unknown): Promise<T> => {
    const res = await fetchImpl(`https://api.telegram.org/bot${encodeURIComponent(token)}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    const json = (await res.json().catch(() => null)) as { ok?: boolean; result?: T; description?: string } | null;
    if (!res.ok || !json?.ok) throw new Error(`Telegram ${method}: ${json?.description ?? `HTTP ${res.status}`}`);
    return json.result as T;
  };
  let name: string | null = null;
  return {
    async username() {
      if (name) return name;
      try {
        name = (await api<{ username?: string }>('getMe', {})).username ?? null;
      } catch {
        return null;
      }
      return name;
    },
    async send(chatId, text) {
      await api('sendMessage', { chat_id: chatId, text, disable_web_page_preview: true });
    },
    async setWebhook(url, secret) {
      await api('setWebhook', { url, secret_token: secret, allowed_updates: ['message'] });
    },
  };
}

const sign = (secret: string, value: string, length: number) => createHmac('sha256', secret).update(value).digest('base64url').slice(0, length);

/** The start code for one order: "<number>_<signature>" (Telegram allows letters, digits, _ and -, up to 64). */
export const linkCode = (number: string, secret: string) => `${number}_${sign(secret, `tg-link:${number}`, 16)}`;

/** The order number in a start code, or null when the code was not made by this shop. */
export function orderFromCode(code: string, secret: string): string | null {
  const m = /^(SC-\d{4}-[0-9A-Z]{5})_([A-Za-z0-9_-]{16})$/.exec(code.trim());
  if (!m) return null;
  const want = Buffer.from(sign(secret, `tg-link:${m[1]}`, 16));
  const got = Buffer.from(m[2]!);
  return want.length === got.length && timingSafeEqual(want, got) ? m[1]! : null;
}

/** The secret Telegram sends back with every webhook call (X-Telegram-Bot-Api-Secret-Token). */
export const webhookSecret = (secret: string) => sign(secret, 'telegram-webhook', 40);

const STATUS_WORDS: Record<string, string> = {
  pending_payment: 'waiting for payment',
  confirmed: 'confirmed and being prepared',
  printing: 'being printed',
  ready_for_pickup: 'ready to collect from the store',
  out_for_delivery: 'out for delivery',
  delivered: 'delivered',
  completed: 'complete',
  cancelled: 'cancelled',
  expired: 'expired',
};

interface TelegramUpdate {
  message?: { text?: string; chat?: { id?: number | string } };
}

export function customerTelegramRouter(ctx: AppContext): Router {
  const router = Router();
  const { db } = ctx.database;
  const secret = ctx.config.cookieSecret;

  /** The order page asks for the link; available: false when the shop has no bot set up. */
  router.get('/orders/:number/telegram', ...ctx.guestOrMember, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const order = await findOrderForAccess(db, String(req.params.number), { user: req.user, token: req.get('x-order-token') ?? undefined }, secret, new Date());
    const bot = ctx.telegramBot;
    const username = bot ? await bot.username() : null;
    if (!username) return res.json({ available: false, url: null, linked: false });
    res.json({ available: true, url: `https://t.me/${username}?start=${linkCode(order.number, secret)}`, linked: !!order.telegramChatId });
  });

  /** Telegram calls this when someone writes to the bot. Always answers 200 so Telegram does not retry. */
  router.post('/webhooks/telegram', ctx.routeLimit('webhook', 60), express.json({ limit: '64kb' }), async (req, res) => {
    const given = Buffer.from(req.get('x-telegram-bot-api-secret-token') ?? '');
    const want = Buffer.from(webhookSecret(secret));
    if (given.length !== want.length || !timingSafeEqual(given, want)) return res.status(401).json({ ok: false });
    res.json({ ok: true });
    const bot = ctx.telegramBot;
    const update = req.body as TelegramUpdate;
    const chatId = update.message?.chat?.id;
    const text = update.message?.text ?? '';
    if (!bot || chatId === undefined) return;
    try {
      const code = /^\/start\s+(\S+)/.exec(text)?.[1];
      const number = code ? orderFromCode(code, secret) : null;
      if (!number) {
        await bot.send(String(chatId), 'Hi! To get updates, open your order on the Sport Heaven website and tap "Get updates on Telegram".');
        return;
      }
      const [order] = await db.update(orders).set({ telegramChatId: String(chatId) }).where(eq(orders.number, number)).returning({ status: orders.status });
      if (!order) return;
      await bot.send(
        String(chatId),
        `✅ You will get updates for order ${number} here.\nRight now it is ${STATUS_WORDS[order.status] ?? order.status.replaceAll('_', ' ')}.\nSport Heaven`,
      );
    } catch (error) {
      ctx.logger.warn({ err: error instanceof Error ? error.message : String(error) }, 'Telegram webhook reply failed');
    }
  });
  return router;
}
