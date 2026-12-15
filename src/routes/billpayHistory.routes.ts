import { Router } from "express";
import { requireUserAuth } from "../middleware/auth.middleware";
import {
  createBillpayRewardHold,
  getBillpayHistory,
  getBillpayHistoryById,
  getBillpaySessionStatus,
} from "../controllers/billpayHistory.controller";

// Mounted at /api/bbps (next to billpay.routes). Auth is per-route so this router
// doesn't put a JWT check in front of other /api/bbps routes.
const router = Router();

// GET /api/bbps/history      — caller's last 50 bill payments
router.get("/history", requireUserAuth, getBillpayHistory);

// GET /api/bbps/history/:id  — one of the caller's bill payments (404 otherwise)
router.get("/history/:id", requireUserAuth, getBillpayHistoryById);

// GET /api/bbps/session/:sessionId/status — caller's payment for that Setu session (webhook-backed)
router.get("/session/:sessionId/status", requireUserAuth, getBillpaySessionStatus);

// POST /api/bbps/rewards/hold — rewards shown on hold until Setu confirms the payment
router.post("/rewards/hold", requireUserAuth, createBillpayRewardHold);

export default router;
