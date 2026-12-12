import { createHash } from 'node:crypto';
import { and, eq, isNull, lt, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import type { Tx } from '../../db/exec.js';
import { idempotencyKeys } from '../../db/schema/index.js';
import { AppError } from '../../lib/errors.js';

const IN_PROGRESS_MS = 60_000;
type Response = { status: number; body: unknown };
type SaveCommittedResponse = (tx: Tx, response: Response) => Promise<void>;
const inProgress = () => new AppError('request_in_progress', 409, 'This order is already being placed; please wait');

// A restart can leave an unfinished claim. Retire it only after the same lease
// used for takeover. A concurrent order commit either wins the row lock and is
// returned below, or loses its claim and rolls back inside saveCommittedResponse.
export async function recoverCheckout(db: Db, scope: string, key: string) {
  const match = and(eq(idempotencyKeys.scope, scope), eq(idempotencyKeys.key, key));
  await db.delete(idempotencyKeys).where(and(match, isNull(idempotencyKeys.statusCode),
    lt(idempotencyKeys.createdAt, new Date(Date.now() - IN_PROGRESS_MS))));
  const [claim] = await db.select({ response: idempotencyKeys.response }).from(idempotencyKeys)
    .where(and(match, sql`${idempotencyKeys.createdAt} > now() - interval '24 hours'`));
  return claim;
}

/** Canonical JSON (sorted keys) hashed, so the same request always gets the same fingerprint. */
export function requestHash(body: unknown): string {
  const canonical = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(canonical)
      : v && typeof v === 'object'
        ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, canonical(x)]))
        : v;
  return createHash('sha256').update(JSON.stringify(canonical(body))).digest('hex');
}

/**
 * Claims a key for order placement. Save a usable response in the order transaction so a retry can
 * recover the order even if payment setup or the final response is interrupted after commit.
 */
export async function withIdempotency(
  db: Db,
  scope: string,
  key: string,
  hash: string,
  fn: (saveCommittedResponse: SaveCommittedResponse) => Promise<Response>,
): Promise<Response> {
  const matchingKey = and(eq(idempotencyKeys.scope, scope), eq(idempotencyKeys.key, key));
  const findClaim = async () => (await db.select().from(idempotencyKeys).where(matchingKey))[0];
  const claimed = await db.insert(idempotencyKeys).values({ scope, key, requestHash: hash }).onConflictDoNothing().returning({ createdAt: idempotencyKeys.createdAt });
  let claimAt = claimed[0]?.createdAt;
  if (claimed.length === 0) {
    const row = await findClaim();
    if (!row) return withIdempotency(db, scope, key, hash, fn);
    if (row.requestHash !== hash) {
      throw new AppError('idempotency_mismatch', 422, 'This Idempotency-Key was already used for a different request');
    }
    if (row.statusCode !== null) return { status: row.statusCode, body: row.response };
    // In flight elsewhere; take it over only if that attempt looks abandoned.
    const takeover = await db
      .update(idempotencyKeys)
      .set({ createdAt: sql`now()` })
      .where(and(matchingKey, eq(idempotencyKeys.requestHash, hash),
        isNull(idempotencyKeys.statusCode), lt(idempotencyKeys.createdAt, new Date(Date.now() - IN_PROGRESS_MS))))
      .returning({ createdAt: idempotencyKeys.createdAt });
    if (takeover.length === 0) throw inProgress();
    claimAt = takeover[0]!.createdAt;
  }

  const ownClaim = and(matchingKey, eq(idempotencyKeys.requestHash, hash),
    sql`date_trunc('milliseconds', ${idempotencyKeys.createdAt}) = ${claimAt!}`);
  const unfinished = and(ownClaim, isNull(idempotencyKeys.statusCode));
  let result: Response;
  try {
    result = await fn(async (tx, response) => {
      const [saved] = await tx.update(idempotencyKeys)
        .set({ statusCode: response.status, response: response.body })
        .where(unfinished)
        .returning({ key: idempotencyKeys.key });
      // A stale worker cannot commit an order after another worker has claimed the key.
      if (!saved) throw inProgress();
    });
  } catch (error) {
    const [released] = await db.delete(idempotencyKeys).where(unfinished).returning({ key: idempotencyKeys.key });
    if (!released) {
      const current = await findClaim();
      if (current?.requestHash === hash && current.statusCode !== null) {
        return { status: current.statusCode, body: current.response };
      }
    }
    throw error;
  }
  await db.update(idempotencyKeys).set({ statusCode: result.status, response: result.body }).where(ownClaim);
  return result;
}
