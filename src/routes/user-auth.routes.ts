import { Router } from "express";
import {
  userSendOtp,
  userResendOtp,
  userVerifyOtp,
  getUserMe,
  userUpdateProfile,
} from "../controllers/user-auth.controller";
import { requireUserAuth } from "../middleware/auth.middleware";
import { validate } from "../middleware/validate.middleware";
import { userAuthIpLimit, otpSendPhoneLimit, otpSendIpLimit, otpVerifyPhoneLimit } from "../middleware/apiLimits";
import { phoneSchema, otpSchema, resendOtpSchema } from "../validations/user-auth.validation";

const router = Router();

// Mobile App User Authentication Routes
router.use(userAuthIpLimit);
router.post("/send-otp", otpSendIpLimit, otpSendPhoneLimit, validate({ body: phoneSchema }), userSendOtp);
router.post("/resend-otp", otpSendIpLimit, otpSendPhoneLimit, validate({ body: resendOtpSchema }), userResendOtp);
router.post("/verify-otp", otpVerifyPhoneLimit, validate({ body: otpSchema }), userVerifyOtp);

// Protected User Profile Routes
router.get("/me", requireUserAuth, getUserMe);
router.patch("/profile", requireUserAuth, userUpdateProfile);
router.put("/profile", requireUserAuth, userUpdateProfile);

export default router;


