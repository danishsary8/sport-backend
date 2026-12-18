import type { Availability } from '../catalog/availability.js';
import type { CustomPrint } from '../pricing/print.js';
import type { Breakdown } from '../pricing/types.js';

export const CART_LIMITS = { maxLines: 30, maxQty: 20, maxUnits: 50 };

export interface CartLineView {
  id: string;
  productSlug: string;
  productName: string;
  brand: string;
  imageUrl: string | null;
  size: string;
  color: string;
  sku: string;
  qty: number;
  maxQty: number;
  availability: Availability;
  lowStockCount: number | null;
  customPrint: CustomPrint | null;
  unitPriceCents: number;
  compareAtCents: number | null;
  printFeeCents: number;
  discountCents: number;
  lineTotalCents: number;
  purchasable: boolean;
  problem: null | 'unavailable' | 'exceeds_stock';
}

export interface CartView {
  id: string | null;
  lines: CartLineView[];
  pricing: Breakdown;
  recoverableSince?: string;
  promoCode: string | null;
  checkoutReady: boolean;
  /** The lowest delivery fee, to show before a method is chosen (null when no delivery is set up). */
  deliveryFromCents: number | null;
  notices: string[];
}

/** Plain and printed lines draw from the same variant inventory. */
export function quantitiesByVariant(lines: { variantId: string; qty: number }[]): Map<string, number> {
  const totals = new Map<string, number>();
  for (const line of lines) totals.set(line.variantId, (totals.get(line.variantId) ?? 0) + line.qty);
  return totals;
}
