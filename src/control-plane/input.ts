import { z } from "zod";

export const mandateInput = z.object({
  agent_id: z.string().min(1).optional(),
  budget_total: z.number().positive().optional(),
  per_purchase_cap: z.number().positive().optional(),
  approval_threshold: z.number().nonnegative().optional(),
  max_purchases: z.number().int().positive().optional(),
  expires_in_hours: z.number().positive().max(8760).optional(),
  categories: z.array(z.string().min(1)).min(1).optional(),
  merchants: z.array(z.string().min(1)).min(1).optional(),
  rail: z.enum(["tbc", "solana"]).optional(),
  tbc_rec_id: z.string().min(1).nullable().optional(),
  intent: z.object({
    product_type: z.string().optional(),
    preference: z.enum(["balanced", "cheapest", "best_rated"]).optional(),
    max_price: z.number().positive().optional(),
    min_rating: z.number().min(0).max(5).optional(),
    note: z.string().optional(),
  }).optional(),
}).passthrough();
