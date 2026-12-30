import { retainGuestCheckout } from '../checkout/recoveryCookie.js';
import { Router } from 'express';
import { z } from 'zod';
import { AppError } from '../../lib/errors.js';
import { validate } from '../../middleware/validate.js';
import type { AppContext } from '../../context.js';
import { readCookie, verify } from '../../lib/signedCookie.js';
import { mergeGuestCart } from '../cart/merge.js';
import { CART_COOKIE, clearCartCookie } from '../cart/owner.js';
import { toUserView } from '../users/view.js';
import { humanCheckUnavailable } from './humanPass.js';
import { verifyTurnstile } from './turnstile.js';

const humanBody = z.object({ token: z.string().trim().min(1).max(2048) });

export function authRouter(ctx: AppContext): Router {
  const router = Router();

  // Called by the frontend right after Firebase sign-in. Creates the user on first login and
  // moves any guest bag (sc_cart cookie) into the member's bag.
  router.post('/auth/session', ctx.routeLimit('session', 20), ...ctx.member, async (req, res) => {
    const raw = readCookie(req, CART_COOKIE);
    const token = raw ? verify(raw, ctx.config.cookieSecret) : null;
    let cartMerged: { mergedLines: number; cappedLines: number } | undefined;
    if (raw) {
      if (token) {
        cartMerged = (await mergeGuestCart(ctx.database.db, token, req.user!.id)) ?? undefined;
        retainGuestCheckout(res, req.user!.id, token, ctx.config);
      }
      clearCartCookie(res, ctx.config);
    }
    res.json({ user: toUserView(req.user!), created: req.userCreated === true, ...(cartMerged ? { cartMerged } : {}) });
  });

  // Cloudflare Turnstile: the sign-in page sends its token here as soon as the check is solved.
  // A pass comes back; the request that creates the account must carry it (X-Human-Pass).
  // Without TURNSTILE_SECRET_KEY (local development) every token passes and no pass is needed.
  router.post('/auth/human', ctx.routeLimit('human', 30), validate({ body: humanBody }), async (req, res) => {
    const secret = ctx.config.turnstileSecretKey;
    if (ctx.humanPasses === null) return void res.json({ ok: true, skipped: true });
    if (!secret || ctx.humanPasses === 'unavailable') throw humanCheckUnavailable();
    const result = await verifyTurnstile({ secret, token: (req.body as z.infer<typeof humanBody>).token, ip: req.ip, fetchImpl: ctx.turnstileFetch });
    if (result.codes.some((code) => code === 'invalid-input-secret' || code === 'missing-input-secret')) {
      throw humanCheckUnavailable();
    }
    if (!result.ok) throw new AppError('human_check_failed', 403, "The security check didn't pass. Try it again.", { codes: result.codes });
    res.json({ ok: true, pass: ctx.humanPasses.issue() });
  });

  return router;
}
