import { and, eq, inArray, isNull, lt, or } from 'drizzle-orm';
import type { Logger } from '../../lib/logger.js';
import type { Db } from '../../db/client.js';
import { payments, type PaymentRow } from '../../db/schema/index.js';
import { AppError } from '../../lib/errors.js';
import { applyProviderResult, type ConfirmSource } from './confirm.js';
import type { PaymentProvider } from './provider.js';

/**
 * Asks the provider about a pending payment, at most once per interval across every caller and instance
 * (the last_checked_at claim is atomic). Provider outages are swallowed: the caller just sees "pending".
 */
export async function refreshPayment(
  deps: { db: Db; payments: PaymentProvider; now: () => Date; logger?: Logger },
  payment: PaymentRow,
  opts: { minIntervalMs?: number; source?: ConfirmSource } = {},
): Promise<PaymentRow> {
  const now = deps.now();
  // Bakong allows 100 checks a day per token, so a pending payment is checked at most every 10 seconds.
  const minInterval = opts.minIntervalMs ?? 10_000;
  const claimed = await deps.db
    .update(payments)
    .set({ lastCheckedAt: now })
    .where(
      and(
        eq(payments.id, payment.id),
        // Cancelled attempts too: an old QR can still be paid, and that payment must be accepted.
        inArray(payments.status, ['pending', 'cancelled', 'expired', 'declined']),
        or(isNull(payments.lastCheckedAt), lt(payments.lastCheckedAt, new Date(now.getTime() - minInterval))),
      ),
    )
    .returning({ id: payments.id });
  if (claimed.length > 0) {
    try {
      const check = await deps.payments.checkTransaction(payment.providerTranId, { raw: payment.raw });
      await applyProviderResult(deps, payment.providerTranId, check, opts.source ?? 'poll');
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      // The customer just keeps seeing "not paid yet"; the reason goes to the server log so it can be fixed.
      const reason = (error.details as { reason?: unknown } | undefined)?.reason;
      deps.logger?.warn(
        { tranId: payment.providerTranId, orderId: payment.orderId, source: opts.source ?? 'poll', code: error.code, reason: typeof reason === 'string' ? reason : error.message },
        'Payment check failed',
      );
    }
  }
  const [fresh] = await deps.db.select().from(payments).where(eq(payments.id, payment.id));
  return fresh ?? payment;
}
