import { z } from 'zod';

export const saleRequest = z.object({
  branchId: z.string().trim().min(1).max(40).optional(),
  idempotencyKey: z.string().uuid().toLowerCase().optional().describe('Reuse this UUID for every retry at this branch. Legacy requests without a key always create a new sale.'),
  lines: z.array(z.object({ variantId: z.string().uuid(), qty: z.number().int().min(1).max(999) })).min(1).max(50),
  note: z.string().trim().max(200).optional(),
});
export const saleResponse = z.object({
  saleId: z.string(),
  lines: z.array(z.object({ variantId: z.string().uuid(), onHand: z.number().int() })),
});
export type SaleResult = z.infer<typeof saleResponse>;
