import { getPublicConfig, quoteRewards } from "../controllers/admin-rewards-config.controller";
import { Router } from "express";
import {
  initiateRedemption,
  confirmRedemption,
  payWithCardForRewards,
  verifyCardOtpForRewards,
  getUserRewardBalance,
} from "../controllers/rewards.controller";
import { requireUserAuth } from "../middleware/auth.middleware";

const router = Router();

// Rewards touch the user's CI Points wallet: always require the user JWT.
// Public reward config (ETag-cached by the app, no login needed)
router.get("/config", getPublicConfig);

router.use(requireUserAuth);

// CI Points Balance inquiry
router.post("/quote", quoteRewards); // authoritative reward preview (logged-in users)
router.get("/balance", getUserRewardBalance);
router.get("/user/balance", getUserRewardBalance);

// Step 1: Initiate redemption & create Razorpay order for ₹11.79 customer platform fee (or ₹61.79 express)
router.post("/initiate-redemption", initiateRedemption);
router.post("/redeem/initiate", initiateRedemption);

// Step 2: Confirm redemption after standard Razorpay payment verification
router.post("/confirm-redemption", confirmRedemption);
router.post("/redeem/confirm", confirmRedemption);

// Tokenized Saved Credit Card Checkout Flow
router.post("/pay-with-card", payWithCardForRewards);
router.post("/verify-card-otp", verifyCardOtpForRewards);

export default router;
