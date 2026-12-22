import { z } from "zod";

// POST /api/bbps/session — every field optional; an empty body opens Setu's biller picker.
export const createBillpaySessionSchema = z
  .object({
    categoryName: z.string().trim().min(1).max(100).optional(),
    billerId: z.string().trim().min(1).max(100).optional(),
    redirectTo: z.enum(["transactions", "disputes"]).optional(),
    billParams: z
      .array(
        z.object({
          name: z.string().trim().min(1),
          value: z.string().trim().min(1),
        })
      )
      .optional(),
  })
  .default({});

export type CreateBillpaySessionBody = z.infer<typeof createBillpaySessionSchema>;

export const fetchCardBillSchema = z.object({
  billerId: z.string().trim().min(1).max(100),
  last4: z.string().trim().min(4).max(4),
  mobileNumber: z.string().trim().optional(),
  cardKey: z.string().trim().min(1).max(160).optional(),
  cardId: z.string().trim().max(100).optional(),
  reason: z.enum(["ADD_CARD", "MANUAL", "BACKGROUND"]).optional(),
  autoFetchConsent: z.boolean().optional(),
});

export type FetchCardBillBody = z.infer<typeof fetchCardBillSchema>;

