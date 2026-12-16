import { Router } from "express";
import { requireUserAuth } from "../middleware/auth.middleware";
import {
  getWalletBalance,
  getWalletLedger,
  withdrawFunds,
} from "../controllers/wallet.controller";

const router = Router();

// All wallet routes require a valid user JWT
router.use(requireUserAuth);

// GET  /api/wallet/balance       — authoritative balance (replaces AsyncStorage)
router.get("/balance", getWalletBalance);

// GET  /api/wallet/ledger        — paginated transaction history
router.get("/ledger", getWalletLedger);

// NOTE: earn-points / earn-cashback were removed from the user API — a client must never
// choose how many points/cash it is credited. Credits come only from server-side events
// (Setu BBPS webhook, verified Razorpay purchases via the reward.credit job).

// POST /api/wallet/withdraw-to-main — Rewards Wallet -> Main Account (CI points or cashback), atomic.
// /withdraw is a kept alias for older app builds.
router.post("/withdraw-to-main", withdrawFunds);
router.post("/withdraw", withdrawFunds);

export default router;
