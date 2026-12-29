import { mergedGuestScope } from './recoveryCookie.js';
import { asc, eq } from 'drizzle-orm';
import { Router, type Request } from 'express';
import { z } from 'zod';
import type { AppContext } from '../../context.js';
import { branches, shippingMethods, shippingRates } from '../../db/schema/index.js';
import { validate } from '../../middleware/validate.js';
import { allowsPickup } from '../branches/pickup.js';
import { cartOwner } from '../cart/owner.js';
import { findCart } from '../cart/service.js';
import { langSchema, shopLabel, type Lang } from '../catalog/i18n.js';
import { loadReturnRules } from '../rma/rules.js';
import { PHNOM_PENH, deliveryOption, type DeliveryChoice } from '../pricing/context.js';
import { availablePaymentMethods, paymentMethodsEnabled } from '../settings/payments.js';
import { pricedCheckout, quoteVersion } from './pricing.js';
import { recoverCheckout, requestHash, withIdempotency } from './idempotency.js';
import { placeOrderSchema, type PlaceOrderInput } from './orderInput.js';
import { placeOrder, type PlacedOrder } from './placeOrder.js';
import { AppError } from '../../lib/errors.js';
import { resolveClientIp } from '../../middleware/rateLimit.js';

const DELIVERY_METHODS = ['pp_rider', 'province_courier'] as const;

export const quoteSchema = z.object({
  fulfillment: z.enum(['delivery', 'pickup']),
  shippingMethodId: z.string().trim().max(40).optional(),
  provinceCode: z.string().trim().regex(/^\d{1,3}$/).optional(),
  pickupBranchId: z.string().trim().max(40).optional(),
  promoCode: z.string().trim().min(1).max(40).optional(),
  lang: langSchema,
});
type QuoteInput = z.infer<typeof quoteSchema>;

export function deliveryChoiceOf(input: Pick<QuoteInput, 'fulfillment' | 'shippingMethodId' | 'provinceCode' | 'pickupBranchId'>): DeliveryChoice {
  return input.fulfillment === 'pickup'
    ? { fulfillment: 'pickup', pickupBranchId: input.pickupBranchId }
    : { fulfillment: 'delivery', methodId: input.shippingMethodId, provinceCode: input.provinceCode };
}

export function checkoutRouter(ctx: AppContext): Router {
  const router = Router();
  const { db } = ctx.database;

  router.get('/checkout/policy', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const { exchangeDays, refundDays } = await loadReturnRules(db);
    const rates = ctx.config.pickupPilotBranchId ? [] : await db.select({
      method: shippingRates.methodId, province: shippingRates.provinceCode,
      feeCents: shippingRates.feeCents, freeOverCents: shippingRates.freeOverCents,
    }).from(shippingRates).innerJoin(shippingMethods, eq(shippingMethods.id, shippingRates.methodId))
      .where(eq(shippingMethods.active, true));
    const rider = rates.filter((r) => r.method === 'pp_rider');
    const courier = rates.filter((r) => r.method === 'province_courier' && r.province !== PHNOM_PENH);
    const summary = (rate: typeof rates[number] | undefined) =>
      rate ? { feeCents: rate.feeCents, freeOverCents: rate.freeOverCents } : null;
    // Province-specific overrides mean a single national price would be misleading.
    res.json({
      exchangeDays, refundDays, pickupOnly: !!ctx.config.pickupPilotBranchId,
      rider: summary(rider.find((r) => r.province === PHNOM_PENH) ?? rider.find((r) => r.province === null)),
      courier: summary(courier.length === 1 && courier[0]?.province === null ? courier[0] : undefined),
    });
  });

  router.post('/checkout/quote', ...ctx.guestOrMember, validate({ body: quoteSchema }), async (req: Request, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const input = req.body as QuoteInput;
    const lang = input.lang as Lang;
    const pilotBranchId = ctx.config.pickupPilotBranchId;
    const cart = await findCart(db, cartOwner(req, ctx.config));
    const priced = await pricedCheckout(db, cart, {
      user: req.user,
      delivery: deliveryChoiceOf(input),
      lang,
      assetBase: ctx.config.assetBaseUrl,
      promoOverride: input.promoCode,
      countedStockBranchId: pilotBranchId,
    });

    const methods = pilotBranchId ? [] : await db.select().from(shippingMethods).where(eq(shippingMethods.active, true)).orderBy(asc(shippingMethods.sort));
    const shippingOptions = [];
    for (const methodId of DELIVERY_METHODS) {
      const method = methods.find((m) => m.id === methodId);
      if (!method) continue;
      const rate = priced.delivery.methodId === methodId
        ? priced.delivery
        : await deliveryOption(db, { fulfillment: 'delivery', methodId, provinceCode: input.provinceCode });
      const fee = rate.rate ? priced.reprice(rate).shippingCents : null;
      shippingOptions.push({ methodId, name: shopLabel(method.nameI18n, lang), available: fee !== null, feeCents: fee, eta: shopLabel(rate.eta ?? null, lang) });
    }
    const pickupBranches = (await db.select({ id: branches.id, name: branches.name, pickupEnabled: branches.pickupEnabled }).from(branches).orderBy(asc(branches.sort)))
      .filter((b) => allowsPickup(b, pilotBranchId))
      .map((b) => ({ id: b.id, name: b.name }));

    const pilotFulfillmentUnavailable = pilotBranchId && (input.fulfillment !== 'pickup'
      || !pickupBranches.some((branch) => !input.pickupBranchId || branch.id === input.pickupBranchId));
    res.json({
      quoteVersion: quoteVersion(priced),
      khrRate: priced.khrRate,
      cart: pilotFulfillmentUnavailable ? { ...priced.view, checkoutReady: false } : priced.view,
      ...(pilotBranchId ? { pickupOnly: true } : {}),
      shippingOptions,
      pickupBranches,
      paymentMethods: pilotFulfillmentUnavailable ? [] : availablePaymentMethods(await paymentMethodsEnabled(db, ctx.config.paymentsCashOnly, ctx.payments.methods), input.fulfillment),
    });
  });

  // Look up a lost checkout response without replaying a purchase or storing the address in the browser.
  router.post('/checkout/recover', ctx.routeLimit('checkout-recover', 20), ...ctx.guestOrMember, validate({ body: z.strictObject({}).default({}) }), async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const owner = cartOwner(req, ctx.config);
    const scope = owner.kind === 'member' ? `user:${owner.userId}` : owner.token ? `guest:${owner.token}` : null;
    const key = req.get('idempotency-key')?.trim();
    if (!key || key.length > 64) throw new AppError('idempotency_key_required', 400, 'Missing order key');
    let claim = scope ? await recoverCheckout(db, scope, key) : undefined;
    if (!claim && owner.kind === 'member') {
      const guestScope = mergedGuestScope(req, owner.userId, ctx.config);
      if (guestScope) claim = await recoverCheckout(db, guestScope, key);
    }
    if (!claim) return void res.json({ status: 'missing' });
    if (!claim.response) return void res.json({ status: 'processing' });
    const { order, orderAccessToken } = claim.response as PlacedOrder;
    res.json({ status: 'placed', number: order.number, orderAccessToken });
  });

  router.post('/orders', ctx.routeLimit('orders', 10), ...ctx.guestOrMember, ctx.routeLimit('orders-member', 5, 'user'), validate({ body: placeOrderSchema }), async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const key = req.get('idempotency-key')?.trim() ?? '';
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(key)) {
      throw new AppError('idempotency_key_required', 400, 'Send a unique Idempotency-Key (a UUID) with every order');
    }
    const owner = cartOwner(req, ctx.config);
    const scope = owner.kind === 'member' ? `user:${owner.userId}` : owner.token ? `guest:${owner.token}` : `ip:${resolveClientIp(req)}`;
    const input = req.body as PlaceOrderInput;
    const result = await withIdempotency(db, scope, key, requestHash(input), async (saveCommittedResponse) => ({
      status: 201,
      body: await placeOrder({ db, payments: ctx.payments, config: ctx.config, now: () => new Date() }, owner, req.user, input,
        (tx, body) => saveCommittedResponse(tx, { status: 201, body })),
    }));
    res.status(result.status).json(result.body);
  });

  return router;
}
