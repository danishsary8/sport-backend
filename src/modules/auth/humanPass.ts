import { AppError } from '../../lib/errors.js';
import { randomBytes } from 'node:crypto';
import { sign, verify } from '../../lib/signedCookie.js';

/** The header a browser sends its pass in, on the request that creates the account. */
export const HUMAN_PASS_HEADER = 'x-human-pass';
export const HUMAN_PASS_TTL_MS = 10 * 60_000;

// Only local/test environments may skip verification. Missing production credentials
// must never allow a new account, even with a pass from a previous deployment.
export type HumanCheck = HumanPasses | 'unavailable' | null;

export function humanCheckUnavailable(): AppError {
  return new AppError('human_check_unavailable', 503, 'Account verification is temporarily unavailable.');
}

const PASS = /^hp1\.([A-Za-z0-9_-]{22})\.(\d{1,15})$/;

/**
 * Proof that a browser passed the Turnstile check: POST /v1/auth/human issues one, and a new account
 * is created only by redeeming one. A pass is signed, lasts 10 minutes and works once, so one solved
 * check can't be reused to create many accounts.
 *
 * Used passes are remembered in this process only. With more than one API instance, a pass could be
 * redeemed once on each, still within its 10 minutes.
 */
export class HumanPasses {
  private readonly used = new Map<string, number>();

  constructor(
    private readonly secret: string,
    private readonly now: () => number = Date.now,
  ) {}

  issue(): string {
    return sign(`hp1.${randomBytes(16).toString('base64url')}.${this.now() + HUMAN_PASS_TTL_MS}`, this.secret);
  }

  /** True once for a genuine, unexpired pass; false for anything else, including a second use. */
  redeem(pass: string | undefined): boolean {
    if (!pass) return false;
    const value = verify(pass, this.secret);
    const match = value ? PASS.exec(value) : null;
    if (!match) return false;
    const [, nonce, expires] = match as unknown as [string, string, string];
    const now = this.now();
    if (Number(expires) <= now) return false;
    this.forgetExpired(now);
    if (this.used.has(nonce)) return false;
    this.used.set(nonce, Number(expires));
    return true;
  }

  /** How many used passes are remembered (for tests). */
  usedCount(): number {
    return this.used.size;
  }

  private forgetExpired(now: number): void {
    for (const [nonce, expires] of this.used) if (expires <= now) this.used.delete(nonce);
  }
}
