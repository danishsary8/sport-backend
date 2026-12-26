import { z } from 'zod';

const branchId = z.string().trim().min(1).max(40);
const cents = z.number().int().nonnegative();
const tender = z.enum(['cash', 'qr']);
export const saleRequest = z.object({
  branchId: branchId.optional(),
  idempotencyKey: z.string().uuid().toLowerCase().optional().describe('Reuse this UUID for every retry at this branch. Legacy requests without a key always create a new sale.'),
  tender: tender.optional(),
  lines: z.array(z.object({
    variantId: z.string().uuid(), qty: z.number().int().min(1).max(999), expectedPriceCents: cents.optional(),
  })).min(1).max(50),
  note: z.string().trim().max(200).optional(),
});
const receipt = z.object({
  at: z.string(), tender: tender.nullable(), totalCents: cents,
  items: z.array(z.object({ sku: z.string(), name: z.string(), size: z.string(), qty: z.number().int(), unitCents: cents })),
});
export const saleResponse = z.object({
  saleId: z.string(),
  lines: z.array(z.object({ variantId: z.string().uuid(), onHand: z.number().int() })),
  receipt: receipt.optional(), // Pre-migration replays have no price snapshot.
});
export const dayQuery = z.object({ branchId: branchId.optional(), date: z.iso.date().optional() });
export const closeRequest = z.object({
  branchId: branchId.optional(), date: z.iso.date(), saleCount: z.number().int().nonnegative(),
  countedCash: cents, countedQr: cents, note: z.string().trim().max(500).optional(),
});
const closure = z.object({
  at: z.string(), actorId: z.string(), countedCash: cents, countedQr: cents,
  cashDifference: z.number().int(), qrDifference: z.number().int(), note: z.string(),
});
export const dayResponse = z.object({
  branchId, date: z.iso.date(), cashCents: cents, qrCents: cents,
  sales: z.array(saleResponse.pick({ saleId: true, receipt: true })), closed: closure.nullable(),
});
export type SaleInput = z.infer<typeof saleRequest> & { branchId: string; actorUserId?: string | null };
export type SaleResult = z.infer<typeof saleResponse>;
export type CloseInput = z.infer<typeof closeRequest> & { actorId: string };
export type Closure = z.infer<typeof closure>;
