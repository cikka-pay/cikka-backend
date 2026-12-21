import { Router, Request, Response } from "express";
import { listSettlements } from "../controllers/settlements.controller";
import { z } from "zod";
import { validate } from "../middleware/validate.middleware";
import { requireRole } from "../middleware/auth.middleware";

const router = Router();

const settlementQuerySchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  status: z.enum(["ALL", "PENDING", "PAID"]).optional(),
});

// Strictly Admin only can view or manage settlements (Neither Executive nor Viewer can access)
router.get("/", requireRole(["ADMIN"]), validate({ query: settlementQuerySchema }), listSettlements);

// Payouts are automatic (Razorpay Route, released after the hold). Sellers cannot create withdrawals or
// trigger disbursements; the only disburse endpoint is the back-office one at /api/razorpay-route/disburse/:id.
const payoutsAreAutomatic = (_req: Request, res: Response) => {
  res.status(410).json({ success: false, error: "Payouts are automatic. Withdrawals are no longer requested manually." });
};
router.post("/withdraw", requireRole(["ADMIN"]), payoutsAreAutomatic);
router.post("/:id/disburse", requireRole(["ADMIN"]), payoutsAreAutomatic);

export default router;
