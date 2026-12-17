import { and, eq, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import type { Exec } from '../../db/exec.js';
import { notificationOutbox, orderItems, orders, type ProductSnapshot } from '../../db/schema/index.js';
import { DeliveryUncertain, type Notifier } from './notifier.js';
import { render, type OrderNotice, type Template } from './templates.js';

export const MAX_ATTEMPTS = 8;
const LEASE_MINUTES = 5;

/** Queues the messages an order event causes. Runs inside the caller's transaction; never sends. */
export async function enqueueOrderNotifications(tx: Exec, event: Template, orderId: string, extra: { reason?: string; paidCents?: number } = {}): Promise<void> {
  const [order] = await tx.select().from(orders).where(eq(orders.id, orderId));
  if (!order) return;
  const items = await tx.select({ snapshot: orderItems.productSnapshot, qty: orderItems.qty }).from(orderItems).where(eq(orderItems.orderId, orderId));
  const payload: OrderNotice = {
    number: order.number,
    status: order.status,
    totalCents: order.totalCents,
    totalKhr: order.totalKhr,
    contactName: order.contactName,
    contactPhone: order.contactPhoneE164,
    contactChannel: order.contactChannel,
    fulfillment: order.fulfillment,
    items: items.map((i) => {
      const s = i.snapshot as Partial<ProductSnapshot>;
      return { name: s.name?.en ?? 'Item', size: s.size ?? '', qty: i.qty };
    }),
    // A cancelled order tells the customer what comes back: the money (it was paid) and the credit they used.
    ...(order.status === 'cancelled'
      ? { cancelled: { refundCents: order.needsRefund && order.paymentStatus === 'paid' ? order.totalCents : 0, creditBackCents: order.userId ? order.creditCents : 0 } }
      : {}),
    ...extra,
  };
  const rows: { channel: 'telegram' | 'email'; recipient: string }[] = [];
  const customerUpdate = event === 'payment_received' || event === 'status_changed' || event === 'refund_recorded';
  if (event !== 'status_changed' && event !== 'refund_recorded') rows.push({ channel: 'telegram', recipient: 'ops' });
  if (customerUpdate && order.contactEmail) rows.push({ channel: 'email', recipient: order.contactEmail });
  // The customer asked for updates on Telegram (they started the bot from their order page).
  if (customerUpdate && order.telegramChatId) rows.push({ channel: 'telegram', recipient: order.telegramChatId });
  if (rows.length === 0) return;
  await tx.insert(notificationOutbox).values(rows.map((r) => ({ ...r, template: event, payload: payload as unknown as Record<string, unknown> })));
}

/** Queues an arbitrary message (already-built payload) for one recipient. */
export async function enqueueMessage(tx: Exec, channel: 'telegram' | 'email', recipient: string, template: Template, payload: OrderNotice): Promise<void> {
  await enqueueMessages(tx, channel, template, [{ recipient, payload }]);
}

export async function enqueueMessages(
  tx: Exec, channel: 'telegram' | 'email', template: Template, messages: { recipient: string; payload: OrderNotice }[],
): Promise<void> {
  if (!messages.length) return;
  await tx.insert(notificationOutbox).values(messages.map(({ recipient, payload }) => ({
    channel, recipient, template, payload: payload as unknown as Record<string, unknown>,
  })));
}

/** Return requests go to ops; decisions go to the member (account email, else the order's contact email, plus the order's Telegram chat). */
export async function enqueueRmaNotification(tx: Exec, template: 'rma_requested' | 'rma_decided', rmaId: string): Promise<void> {
  const r = await tx.execute<{
    number: string; resolution: string; status: string; refund_cents: number; credit_cents: number; decision_note: string | null; item_count: number;
    order_number: string; status_o: string; total_cents: number; total_khr: number; contact_name: string; contact_phone_e164: string;
    contact_channel: string; fulfillment: string; contact_email: string | null; user_email: string | null; telegram_chat_id: string | null;
  }>(sql`
    select r.number, r.resolution, r.status, r.refund_cents, r.decision_note,
      (select coalesce(sum(delta_cents), 0)::int from store_credit_ledger l where l.rma_id = r.id and l.reason = 'rma') as credit_cents,
      (select coalesce(sum(qty), 0)::int from rma_items i where i.rma_id = r.id) as item_count,
      o.number as order_number, o.status as status_o, o.total_cents, o.total_khr, o.contact_name, o.contact_phone_e164, o.contact_channel,
      o.fulfillment, o.contact_email, o.telegram_chat_id, u.email as user_email
    from rma_requests r join orders o on o.id = r.order_id left join users u on u.id = r.user_id where r.id = ${rmaId}`);
  const row = r.rows[0];
  if (!row) return;
  const payload: OrderNotice = {
    number: row.order_number, status: row.status_o, totalCents: row.total_cents, totalKhr: row.total_khr, contactName: row.contact_name,
    contactPhone: row.contact_phone_e164, contactChannel: row.contact_channel, fulfillment: row.fulfillment, items: [],
    rma: { number: row.number, resolution: row.resolution, status: row.status, refundCents: row.refund_cents, creditCents: row.credit_cents, decisionNote: row.decision_note, itemCount: row.item_count },
  };
  if (template === 'rma_requested') await enqueueMessage(tx, 'telegram', 'ops', template, payload);
  else {
    const to = row.user_email ?? row.contact_email;
    if (to) await enqueueMessage(tx, 'email', to, template, payload);
    // Like status updates: the customer asked for this order's news on Telegram (often their only channel).
    if (row.telegram_chat_id) await enqueueMessage(tx, 'telegram', row.telegram_chat_id, template, payload);
  }
}

const uncertain = new DeliveryUncertain().message;

/** Claim each row immediately before sending. A lost acknowledgement must never trigger an automatic resend. */
export async function processOutbox(
  db: Db,
  notifiers: { telegram: Notifier; email: Notifier },
  now: Date,
  limit = 20,
  onExhausted?: (event: { id: number; channel: string }) => void,
): Promise<{ sent: number; failed: number; skipped: number }> {
  const started = Date.now();
  const interrupted = await db.execute<{ id: string; channel: string }>(sql`
    update notification_outbox set status = 'failed', last_error = ${uncertain}
    where status = 'sending' and next_attempt_at <= ${now} returning id, channel`);
  for (const row of interrupted.rows) onExhausted?.({ id: Number(row.id), channel: row.channel });

  const due = await db.execute<{ id: string; attempts: number }>(sql`
    select id, attempts from notification_outbox
    where status = 'pending' and date_trunc('milliseconds', next_attempt_at) <= ${now}
    order by id limit ${limit}`);
  const result = { sent: 0, failed: interrupted.rows.length, skipped: 0 };
  for (const candidate of due.rows) {
    const claim = await db.execute<{ channel: 'telegram' | 'email'; recipient: string; template: Template; payload: OrderNotice }>(sql`
      update notification_outbox set status = 'sending', attempts = attempts + 1,
        next_attempt_at = ${new Date(now.getTime() + (Date.now() - started) + LEASE_MINUTES * 60_000)}
      where id = ${candidate.id} and status = 'pending' and attempts = ${candidate.attempts}
      returning channel, recipient, template, payload`);
    const row = claim.rows[0];
    if (!row) continue;
    const id = Number(candidate.id);
    const attempts = candidate.attempts + 1;
    const owned = and(eq(notificationOutbox.id, id), eq(notificationOutbox.status, 'sending'), eq(notificationOutbox.attempts, attempts));
    const notifier = notifiers[row.channel];
    if (!notifier.configured) {
      await db.update(notificationOutbox).set({ status: 'skipped', lastError: 'not configured', attempts: candidate.attempts }).where(owned);
      result.skipped += 1;
      continue;
    }
    try {
      const message = render(row.template, row.payload, row.channel, row.channel === 'email' || row.recipient !== 'ops' ? 'customer' : 'ops');
      await notifier.send({ channel: row.channel, to: row.recipient, deliveryKey: `sport-outbox-${candidate.id}`, ...message });
    } catch (error) {
      const stop = error instanceof DeliveryUncertain || attempts >= MAX_ATTEMPTS;
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 300);
      await db.update(notificationOutbox).set({
        lastError: message,
        status: stop ? 'failed' : 'pending',
        nextAttemptAt: new Date(now.getTime() + Math.min(2 ** attempts, 60) * 60_000),
      }).where(owned);
      result.failed += 1;
      if (stop) onExhausted?.({ id, channel: row.channel });
      continue;
    }
    // Keep persistence outside the provider catch. If this fails, recovery handles the sending row.
    await db.update(notificationOutbox).set({ status: 'sent', sentAt: now, lastError: null }).where(owned);
    result.sent += 1;
  }
  return result;
}

/** Resume delivery without resetting attempts. Concurrent operators cannot queue the same failure twice. */
export async function retryFailedNotification(db: Db, id: number, attempts: number, verifiedUnsent = false): Promise<boolean> {
  const result = await db.execute(sql`
    update notification_outbox set status = 'pending', next_attempt_at = now()
    where id = ${id} and status = 'failed' and sent_at is null and attempts = ${attempts}
      and (${verifiedUnsent} or (attempts >= ${MAX_ATTEMPTS} and last_error is distinct from ${uncertain}))
    returning id`);
  return result.rows.length === 1;
}
