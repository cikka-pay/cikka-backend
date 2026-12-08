import { Router } from "express";
import {
  getPaymentConfig,
  createOrder,
  verifyPayment,
  processCustomPayment,
  payWithCard,
  verifyCardOtp,
  razorpayCustomCallback,
} from "../controllers/payment.controller";
import { optionalUserAuth } from "../middleware/auth.middleware";

const router = Router();

// Allow seamless checkout for both authenticated users and guest checkouts
router.use(optionalUserAuth);

// Public Razorpay key config for Custom Checkout
router.get("/config", getPaymentConfig);

// Create Razorpay payment order
router.post("/create-order", createOrder);

// Verify Razorpay payment signature
router.post("/verify-payment", verifyPayment);

// Dedicated Tokenized Card Checkout (Bank 3DS OTP Authentication)
router.post("/pay-with-card", payWithCard);
router.post("/verify-card-otp", verifyCardOtp);

// Process customizable in-app payment directly via Razorpay REST API (no popup)
router.post("/process-custom", processCustomPayment);
router.post("/process-custom-payment", processCustomPayment);

// Redirect callback for Razorpay Custom Checkout in WebView (redirect: true)
router.post("/custom-callback", razorpayCustomCallback);
router.get("/custom-callback", razorpayCustomCallback);

export default router;
