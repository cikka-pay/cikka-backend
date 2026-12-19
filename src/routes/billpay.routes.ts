import { Router } from "express";
import { requireUserAuth } from "../middleware/auth.middleware";
import { validate } from "../middleware/validate.middleware";
import {
  createBillpaySessionSchema,
  fetchCardBillSchema,
} from "../validations/billpay.validation";
import {
  createBillpaySession,
  fetchCardBillController,
  getCardBillsController,
} from "../controllers/billpaySession.controller";

// Setu BillPay pre-built screens & headless fetch (spec 002). Mounted at /api/bbps.
const router = Router();

router.post("/session", requireUserAuth, validate({ body: createBillpaySessionSchema }), createBillpaySession);
router.post("/fetch-card-bill", requireUserAuth, validate({ body: fetchCardBillSchema }), fetchCardBillController);
router.get("/card-bills", requireUserAuth, getCardBillsController);

export default router;
