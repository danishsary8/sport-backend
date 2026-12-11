import { createHmac, timingSafeEqual } from 'node:crypto';
import express, { Router } from 'express';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { AppContext } from '../../context.js';
import { products, stockAlerts, variants } from '../../db/schema/index.js';
import { AppError } from '../../lib/errors.js';
import { validate } from '../../middleware/validate.js';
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

/** The start code for a back-in-stock alert: "a_<alert id without dashes>_<signature>" (51 characters). */
export const alertCode = (alertId: string, secret: string) => {
  const hex = alertId.replaceAll('-', '');
  return `a_${hex}_${sign(secret, `tg-alert:${hex}`, 16)}`;
};

/** The alert id in a start code, or null when the code was not made by this shop. */
export function alertFromCode(code: string, secret: string): string | null {
  const m = /^a_([0-9a-f]{32})_([A-Za-z0-9_-]{16})$/.exec(code.trim());
  if (!m) return null;
  const want = Buffer.from(sign(secret, `tg-alert:${m[1]}`, 16));
  const got = Buffer.from(m[2]!);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  const h = m[1]!;
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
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

  /**
   * "Notify me when it's back" on a sold-out size: makes an alert and returns the bot link that finishes it.
   * available: false when the shop has no Telegram bot set up.
   */
  router.post(
    '/catalog/variants/:id/alert',
    ctx.routeLimit('stock-alerts', 10),
    ...ctx.guestOrMember,
    validate({ params: z.object({ id: z.string().uuid() }) }),
    async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const bot = ctx.telegramBot;
      const username = bot ? await bot.username() : null;
      if (!username) return res.json({ available: false, url: null });
      const [v] = await db
        .select({ id: variants.id })
        .from(variants)
        .innerJoin(products, eq(products.id, variants.productId))
        .where(and(eq(variants.id, String(req.params.id)), eq(variants.status, 'active'), eq(products.status, 'active')));
      if (!v) throw new AppError('not_found', 404, 'That size was not found');
      const [alert] = await db.insert(stockAlerts).values({ variantId: v.id, userId: req.user?.id ?? null }).returning({ id: stockAlerts.id });
      res.status(201).json({ available: true, url: `https://t.me/${username}?start=${alertCode(alert!.id, secret)}` });
    },
  );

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
      const alertId = code ? alertFromCode(code, secret) : null;
      if (alertId) {
        const linked = await db.execute<{ name: string; size: string }>(sql`
          update stock_alerts a set chat_id = ${String(chatId)}
          from variants v join products p on p.id = v.product_id
          where a.id = ${alertId} and v.id = a.variant_id and a.notified_at is null
            and not exists (select 1 from stock_alerts o where o.variant_id = a.variant_id and o.chat_id = ${String(chatId)} and o.notified_at is null and o.id <> a.id)
          returning coalesce(p.name_i18n->>'en', p.slug) as name, v.size_label as size`);
        const row = linked.rows[0];
        await bot.send(String(chatId), row ? `🔔 Done! We'll message you here when ${row.name} in ${row.size} is back in stock.\nSport Heaven` : "🔔 You're already on the list for this size. We'll message you when it's back.\nSport Heaven");
        return;
      }
      const number = code ? orderFromCode(code, secret) : null;
      if (!number) {
        await bot.send(String(chatId), 'Hi! To get updates, open your order on the Sport Heaven website and tap "Get updates on Telegram".');
        return;
      }
      // The start code does not expire, so a shared link moves the updates; the chat that had them is told.
      const moved = await db.execute<{ status: string; previous: string | null }>(sql`
        update orders o set telegram_chat_id = ${String(chatId)}
        from (select id, telegram_chat_id as previous from orders where number = ${number} for update) before
        where o.id = before.id
        returning o.status, before.previous`);
      const order = moved.rows[0];
      if (!order) return;
      if (order.previous && order.previous !== String(chatId)) {
        await bot
          .send(order.previous, `ℹ️ Updates for order ${number} now go to another Telegram account. If that wasn't you, open your order on the Sport Heaven website and tap "Get updates on Telegram" again.\nSport Heaven`)
          .catch(() => {});
      }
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
