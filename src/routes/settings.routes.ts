import { Router } from "express";
import {
  getProfile,
  getSettings,
  updateSettings,
  updateProfile,
} from "../controllers/settings.controller";
import { z } from "zod";
import { validate } from "../middleware/validate.middleware";

const router = Router();

const updateSettingsSchema = z.object({
  // Notification preferences
  notifyLowStock:   z.boolean().optional(),
  notifyNewOrder:   z.boolean().optional(),
  notifySettlement: z.boolean().optional(),
  notifyEmail:      z.boolean().optional(),
  notifyWhatsapp:   z.boolean().optional(),
  // Operational preferences (Strict Policy: Only T+7 and T+14)
  settlementCycle:  z.enum(["T_PLUS_7", "T_PLUS_14"]).optional(),
  returnPolicy:     z.string().optional(),
  fulfillmentType:  z.enum(["SELF", "THREE_PL", "CIKKA"]).optional(),
  lowStockDefault:  z.number().int().min(0).optional(),
});

import { requireRole } from "../middleware/auth.middleware";

router.get("/profile", getProfile);
router.patch("/profile", requireRole(["ADMIN"]), updateProfile);
router.get("/", getSettings);
router.patch("/", requireRole(["ADMIN"]), validate({ body: updateSettingsSchema }), updateSettings);

// Vice-versa warning strike adjustments
// Strikes are managed by Cikka staff only (a seller must never be able to clear its own suspension).
const staffOnly = (_req: any, res: any) => res.status(410).json({ success: false, error: "Warning adjustments are handled by Cikka support." });
router.post("/warning/decrement", staffOnly);
router.post("/warning/reset", staffOnly);

export default router;

