import { Router } from "express";
import {
  handleRouteWebhook,
  triggerRouteDisburse,
  createLinkedAccountHandler,
  processEligibleSettlementsHandler,
} from "../controllers/razorpay-route.controller";
import { requireSuperAdmin } from "../middleware/auth.middleware";

const router = Router();

// Razorpay Route webhook — authenticated by mandatory HMAC signature (no JWT).
router.post("/webhook", handleRouteWebhook);

// Everything below moves money or provisions payout accounts: admin only.
router.use(requireSuperAdmin); // moves money: super admin only

// Disburse or release hold for a specific settlement ID
router.post("/disburse/:id", triggerRouteDisburse);

// Process and release all eligible T+7 holds automatically
router.post("/process-eligible-holds", processEligibleSettlementsHandler);
router.post("/process-eligible", processEligibleSettlementsHandler);

// Provision or re-sync linked account
router.post("/create-account", createLinkedAccountHandler);

export default router;

