import { postgresError } from '../../db/errors.js';
import type { Db } from '../../db/client.js';
import type { Tx } from '../../db/exec.js';
import { AppError } from '../../lib/errors.js';

const RETRYABLE = new Set(['40001', '40P01']);

/**
 * Runs fn in a SERIALIZABLE transaction, retrying serialization failures and deadlocks with exponential
 * backoff. When the retries run out the shopper gets a retryable 503, never a 500.
 */
export async function withSerializable<T>(db: Db, fn: (tx: Tx) => Promise<T>, attempts = 8, baseDelayMs = 15): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.transaction(fn, { isolationLevel: 'serializable' });
    } catch (error) {
      const code = postgresError(error)?.code;
      if (!code || !RETRYABLE.has(code)) throw error;
      if (attempt >= attempts) {
        throw new AppError('busy', 503, 'Lots of people are checking out right now. Please try again in a moment.');
      }
      const delay = Math.min(400, baseDelayMs * 2 ** (attempt - 1));
      await new Promise((r) => setTimeout(r, delay / 2 + Math.random() * delay));
    }
  }
}
