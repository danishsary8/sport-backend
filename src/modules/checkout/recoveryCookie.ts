import type { Request, Response } from 'express';
import type { Config } from '../../config/env.js';
import { readCookie, sign, verify } from '../../lib/signedCookie.js';

const cookie = 'sc_checkout_guest';
const lifetime = 24 * 60 * 60 * 1000;
const path = '/v1/checkout/recover';

export function retainGuestCheckout(res: Response, memberId: string, guestToken: string, config: Config): void {
  const value = [memberId, guestToken, Date.now() + lifetime].join(':');
  res.cookie(cookie, sign(value, config.cookieSecret), {
    path, httpOnly: true, sameSite: 'lax', secure: config.nodeEnv === 'production', maxAge: lifetime,
  });
}

export function mergedGuestScope(req: Request, memberId: string, config: Config): string | undefined {
  const signed = readCookie(req, cookie);
  const value = signed && verify(signed, config.cookieSecret);
  if (!value) return;
  const [owner, token, expiresAt] = value.split(':');
  if (owner === memberId && token && Number(expiresAt) > Date.now()) return 'guest:' + token;
}
