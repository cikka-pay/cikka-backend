import { Request, Response } from "express";
import { ensureReferralCode } from "../services/referral.service";
import { asyncHandler } from "../utils/asyncHandler";
import { AUTH_ERRORS } from "../constants/errors";
import {
  sendUserOtpService,
  resendUserOtpService,
  verifyUserOtpService,
  getUserProfileService,
  updateUserProfileService,
} from "../services/user-auth.service";

/**
 * Mobile App Auth: Send OTP to user phone
 */
export const userSendOtp = asyncHandler(async (req: Request, res: Response) => {
  const { phone: phoneRaw } = req.body;
  const result: any = await sendUserOtpService(phoneRaw);
  const { otp, isDev, isExistingUser, isVerified } = result;

  res.status(200).json({
    message: result.viaAlternate
      ? `This is an alternate number. We sent the OTP to your registered number ${result.otpSentTo}.`
      : "OTP sent successfully to mobile app user",
    isExistingUser,
    isVerified,
    // Alternate-number login: the app shows "OTP sent to your registered number +91 98XXXXXX12".
    ...(result.viaAlternate && { viaAlternate: true, otpSentTo: result.otpSentTo }),
    ...(isDev && { devOtp: otp }),
  });
});

/**
 * Mobile App Auth: Resend OTP to user phone (SMS or Voice)
 */
export const userResendOtp = asyncHandler(async (req: Request, res: Response) => {
  const { phone: phoneRaw, retryType } = req.body;
  const { otp, isDev, message } = await resendUserOtpService(phoneRaw, retryType);

  res.status(200).json({
    message,
    ...(isDev && { devOtp: otp }),
  });
});

/**
 * Mobile App Auth: Verify OTP & issue User JWT
 */
export const userVerifyOtp = asyncHandler(async (req: Request, res: Response) => {
  const { phone: phoneRaw, otp, referralCode } = req.body;

  try {
    const result = await verifyUserOtpService(phoneRaw, otp, referralCode, {
      deviceId: String(req.headers["x-device-id"] || "").trim().slice(0, 128) || null,
      ip: req.ip || null,
    });
    res.status(200).json({
      message: "Mobile App login successful",
      token: result.token,
      user: result.user,
      isExistingUser: result.isExistingUser,
      isVerified: result.isVerified,
      onboardingStep: result.onboardingStep,
      referralApplied: result.referralApplied,
      referralStatus: result.referralStatus,
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message || AUTH_ERRORS.INVALID_OTP });
  }
});


/**
 * Mobile App Auth: Get current user profile
 */
export const getUserMe = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user?.id;

  if (!userId) {
    res.status(401).json({ error: AUTH_ERRORS.UNAUTHORIZED });
    return;
  }

  try {
    const user = await getUserProfileService(userId);
    // Always return the user's real referral code (older accounts may not have one yet).
    const referralCode = await ensureReferralCode(userId).catch(() => null);
    res.status(200).json({ user: user ? { ...user, referralCode } : user });
  } catch (err: any) {
    res.status(404).json({ error: err.message || AUTH_ERRORS.USER_NOT_FOUND });
  }
});

/**
 * Mobile App Auth: Update current user profile
 */
export const userUpdateProfile = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user?.id;
  const { name, email, profilePic } = req.body;

  if (!userId) {
    res.status(401).json({ error: AUTH_ERRORS.UNAUTHORIZED });
    return;
  }

  try {
    const updated = await updateUserProfileService(userId, { name, email, profilePic });
    res.status(200).json({ success: true, user: updated });
  } catch (err: any) {
    res.status(400).json({ error: err.message || "Failed to update profile" });
  }
});

// Backward compatibility exports
export const customerSendOtp = userSendOtp;
export const customerResendOtp = userResendOtp;
export const customerVerifyOtp = userVerifyOtp;
export const getCustomerMe = getUserMe;
