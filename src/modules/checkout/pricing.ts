import { createHash } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import type { Exec } from '../../db/exec.js';
import { cartItems, type CartItemRow, type CartRow, type UserRow } from '../../db/schema/index.js';
import { CART_LIMITS, quantitiesByVariant, type CartLineView, type CartView } from '../cart/types.js';
import { sellable, variantInfo, type VariantInfo } from '../cart/variants.js';
import { availabilityOf, publicMaxQty } from '../catalog/availability.js';
import { pick, type Lang } from '../catalog/i18n.js';
import { safetyBuffer } from '../catalog/listing.js';
import { assetUrl } from '../catalog/view.js';
import { deliveryOption, findPromotion, loadRules, tierFor, type DeliveryChoice } from '../pricing/context.js';
import { priceCart } from '../pricing/engine.js';
import type { CustomPrint } from '../pricing/print.js';
import type { Breakdown, DeliveryInput, PriceLineInput, PricingInput } from '../pricing/types.js';

export interface CheckoutPricingOptions {
  user?: Pick<UserRow, 'id' | 'phoneE164'>;
  delivery: DeliveryChoice;
  lang: Lang;
  assetBase: string;
  now?: Date;
  countedStockBranchId?: string;
  /** Price with this code instead of the one saved on the cart (undefined = use the cart's). */
  promoOverride?: string | null;
}

// Compare commercial terms only. Stock counts, localized copy and image
// URLs may change without changing what the shopper agreed to buy.
export function quoteVersion({ view, pricing, khrRate, items }: PricedCheckout): string {
  const lines = view.lines.map((line, i) => [
    line.id, items[i]!.variantId, line.qty, line.customPrint, line.unitPriceCents,
    line.printFeeCents, line.discountCents, line.lineTotalCents,
  ]);
  return createHash('sha256').update(JSON.stringify([
    lines, view.promoCode, pricing.shippingCents, pricing.totalCents, pricing.totalKhr, khrRate,
  ])).digest('hex');
}

export interface PricedCheckout {
  khrRate: number;
  cart: CartRow | undefined;
  items: CartItemRow[];
  infos: Map<string, VariantInfo>;
  pricing: Breakdown;
  view: CartView;
  /** The promotion that actually applied, if any. */
  promotionId: string | null;
  /** Same bag, different delivery choice (no database calls). */
  delivery: Awaited<ReturnType<typeof deliveryOption>>;
  reprice(delivery: DeliveryInput): Breakdown;
}

/**
 * The one pricing path for the bag, the checkout quote and order placement:
 * current prices, stock, member tier, promo and delivery choice, through priceCart.
 */
export async function pricedCheckout(db: Exec, cart: CartRow | undefined, opts: CheckoutPricingOptions): Promise<PricedCheckout> {
  // One after another: inside a transaction they share one client, which can't run queries in parallel.
  const buffer = await safetyBuffer(db);
  const rules = await loadRules(db);
  const tier = await tierFor(db, opts.user);
  const delivery = await deliveryOption(db, opts.delivery);
  // What delivery costs before a province or method is chosen: the lowest delivery fee (pickup is free).
  const from = await db.execute<{ fee: number | null }>(sql`select min(fee_cents)::int as fee from shipping_rates where method_id <> 'pickup'`);
  const items = cart ? await db.select().from(cartItems).where(eq(cartItems.cartId, cart.id)).orderBy(cartItems.createdAt, cartItems.id) : [];
  const infos = await variantInfo(db, [...new Set(items.map((i) => i.variantId))], buffer, opts.countedStockBranchId);
  const promoCode = opts.promoOverride !== undefined ? opts.promoOverride : (cart?.promoCode ?? null);
  const promoLookup = promoCode ? await findPromotion(db, promoCode, opts.now ?? new Date(), opts.lang, tier) : null;

  const inputs: PriceLineInput[] = items.map((item) => {
    const info = infos.get(item.variantId);
    return {
      lineId: item.id,
      categorySlug: info?.category_slug ?? '',
      brandSlug: info?.brand_slug ?? '',
      unitPriceCents: info?.price_cents ?? 0,
      compareAtCents: info?.compare_at_cents ?? null,
      qty: item.qty,
      customPrint: (item.customPrint as CustomPrint | null) ?? null,
      purchasable: sellable(info),
    };
  });
  const input: PricingInput = {
    lines: inputs,
    tier,
    promo: {
      promotion: promoLookup && 'promotion' in promoLookup ? promoLookup.promotion : null,
      rejectedMessage: promoLookup && 'rejectedMessage' in promoLookup ? promoLookup.rejectedMessage : undefined,
      enteredCode: promoCode ? promoCode.trim().toUpperCase() : null,
    },
    delivery,
    rules,
  };
  const pricing = priceCart(input, opts.lang);

  const totals = quantitiesByVariant(items);
  const lines: CartLineView[] = items.map((item, i) => {
    const info = infos.get(item.variantId);
    const priced = pricing.lines[i]!;
    const purchasable = sellable(info);
    const units = info?.units ?? 0;
    const otherQty = totals.get(item.variantId)! - item.qty;
    const remaining = Math.max(0, units - otherQty);
    const maxQty = Math.max(0, publicMaxQty(units, CART_LIMITS.maxQty + otherQty) - otherQty);
    return {
      id: item.id,
      productSlug: info?.product_slug ?? '',
      productName: info ? (pick(info.name_i18n, opts.lang) ?? info.product_slug) : opts.lang === 'km' ? 'ទំនិញនេះលែងមានលក់ហើយ' : 'Unavailable item',
      brand: info?.brand_name ?? '',
      imageUrl: assetUrl(opts.assetBase, info?.image_path),
      size: info?.size_label ?? '',
      color: info?.color ?? '',
      sku: info?.sku ?? '',
      qty: item.qty,
      maxQty,
      ...availabilityOf(info?.units ?? 0),
      customPrint: (item.customPrint as CustomPrint | null) ?? null,
      unitPriceCents: info?.price_cents ?? 0,
      compareAtCents: info?.compare_at_cents ?? null,
      printFeeCents: priced.printFeeCents,
      discountCents: priced.discountCents,
      lineTotalCents: priced.totalCents,
      purchasable,
      problem: !purchasable ? 'unavailable' : item.qty > Math.min(remaining, CART_LIMITS.maxQty) ? 'exceeds_stock' : null,
    };
  });

  const view: CartView = {
    id: cart?.id ?? null,
    lines,
    pricing,
    ...(cart && lines.length && (opts.now ?? new Date()).getTime() - cart.updatedAt.getTime() >= 86_400_000
      ? { recoverableSince: cart.updatedAt.toISOString() }
      : {}),
    promoCode: cart?.promoCode ?? null,
    checkoutReady: lines.length > 0 && lines.every((l) => l.problem === null) && pricing.shippingCents !== null,
    deliveryFromCents: from.rows[0]?.fee ?? null,
    notices: ["Items in your bag aren't reserved until you check out"],
  };
  return {
    cart,
    khrRate: rules.khrRate,
    items,
    infos,
    pricing,
    view,
    delivery,
    reprice: (d) => priceCart({ ...input, delivery: d }, opts.lang),
    promotionId: promoLookup && 'promotionId' in promoLookup && pricing.promo.applied ? promoLookup.promotionId : null,
  };
}
