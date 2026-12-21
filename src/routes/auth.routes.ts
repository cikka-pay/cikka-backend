import { Router } from "express";
import {
  signupSendPhoneOtp,
  signupVerifyPhoneOtp,
  signupSendEmailOtp,
  signupVerifyEmailOtp,
  signupSetPassword,
  signinSendOtp,
  signinVerifyOtp,
  forgotPasswordSendOtp,
  forgotPasswordVerifyOtp,
  forgotPasswordReset,
  resendSellerOtp,
  sellerLogin,
  getMe,
  switchAccount,
} from "../controllers/auth.controller";
import { staffLoginIpLimit, staffLoginIdentLimit } from "../middleware/apiLimits";
import { requireAuth } from "../middleware/auth.middleware";
import { z } from "zod";
import { validate } from "../middleware/validate.middleware";
import { sellerResendOtpSchema } from "../validations/auth.validation";

const router = Router();

// Zod schemas for validation
const phoneSchema = z.object({
  // Accept plain 10-digit ("9876543210") or +91-prefixed ("+919876543210").
  // Backend normalises to E.164 via normalizePhone() — country code always 91.
  phone: z.string().regex(/^(\+91)?[0-9]\d{9}$/, "Enter a valid 10-digit mobile number"),
});

const phoneOtpSchema = phoneSchema.extend({
  otp: z.string().min(4, "OTP must be at least 4 digits").max(6, "OTP must be at most 6 digits"),
});
const emailSchema = z.object({
  email: z.string().email("Invalid email format"),
});
const emailOtpSchema = emailSchema.extend({
  otp: z.string().min(4, "OTP must be at least 4 digits").max(6, "OTP must be at most 6 digits"),
});
const passwordSchema = z.object({
  password: z.string().min(8, "Password must be at least 8 characters"),
});

// Signup Flow
router.post("/signup/send-phone-otp", staffLoginIpLimit, staffLoginIdentLimit, validate({ body: phoneSchema }), signupSendPhoneOtp);
router.post("/signup/verify-phone-otp", staffLoginIpLimit, staffLoginIdentLimit, validate({ body: phoneOtpSchema }), signupVerifyPhoneOtp);

// The next steps require the temporary signupToken (JWT) issued by phone verification
router.post("/signup/send-email-otp", requireAuth, validate({ body: emailSchema }), signupSendEmailOtp);
router.post("/signup/verify-email-otp", requireAuth, validate({ body: emailOtpSchema }), signupVerifyEmailOtp);
router.post("/signup/set-password", requireAuth, validate({ body: passwordSchema }), signupSetPassword);

// Direct Password Login
router.post("/login", staffLoginIpLimit, staffLoginIdentLimit, sellerLogin);

// Signin Flow (Phone OTP)
router.post("/signin/send-otp", staffLoginIpLimit, staffLoginIdentLimit, validate({ body: phoneSchema }), signinSendOtp);

router.post("/signin/verify-otp", staffLoginIpLimit, staffLoginIdentLimit, validate({ body: phoneOtpSchema }), signinVerifyOtp);

// Switch Active Organization / Role
router.post("/switch-account", requireAuth, switchAccount);

// Common Resend OTP endpoint
router.post("/resend-otp", staffLoginIpLimit, staffLoginIdentLimit, validate({ body: sellerResendOtpSchema }), resendSellerOtp);

// Forgot Password Flow
router.post("/forgot-password/send-otp", staffLoginIpLimit, staffLoginIdentLimit, validate({ body: phoneSchema }), forgotPasswordSendOtp);
router.post("/forgot-password/verify-otp", staffLoginIpLimit, staffLoginIdentLimit, validate({ body: phoneOtpSchema }), forgotPasswordVerifyOtp);
// Reset requires the resetToken (JWT) issued by verify-otp
router.post("/forgot-password/reset", requireAuth, validate({ body: passwordSchema }), forgotPasswordReset);

// Current User
router.get("/me", requireAuth, getMe);

export default router;

