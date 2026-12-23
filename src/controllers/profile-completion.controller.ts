import { Request, Response } from "express";
import { asyncHandler } from "../utils/asyncHandler";
import {
  getProfileCompletion,
  onProfileChanged,
  ProfileError,
  removeAlternatePhone,
  sendAlternatePhoneOtp,
  updateProfileDetails,
  verifyAlternatePhoneOtp,
} from "../services/profileCompletion.service";

const fail = (res: Response, err: any) => {
  if (err instanceof ProfileError) {
    res.status(err.status).json({ success: false, errorCode: err.code, field: err.field, message: err.message });
    return true;
  }
  return false;
};

const wrap = (fn: (req: Request, res: Response, userId: string) => Promise<void>) =>
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user?.id;
    if (!userId) {
      res.status(401).json({ success: false, message: "Please log in again to continue." });
      return;
    }
    try {
      await fn(req, res, userId);
    } catch (err: any) {
      if (!fail(res, err)) throw err;
    }
  });

/** GET /api/user/profile-completion — checklist, bonus & boost status. */
export const getStatus = wrap(async (_req, res, userId) => {
  let data = await getProfileCompletion(userId);
  // Self-heal: profile complete but the joining bonus never landed (e.g. completed before the trigger existed, or the credit failed once).
  if (data?.profileComplete && !data.bonus?.credited) {
    await onProfileChanged(userId).catch((e: any) => console.error(`[Profile] self-heal failed for ${userId}: ${e?.message}`));
    data = await getProfileCompletion(userId);
  }
  if (!data) {
    res.status(404).json({ success: false, message: "Account not found." });
    return;
  }
  res.json({ success: true, data });
});

/** PATCH /api/user/profile-completion — body: { email? } */
export const updateDetails = wrap(async (req, res, userId) => {
  const { email } = req.body || {};
  const data = await updateProfileDetails(userId, { email });
  res.json({ success: true, data });
});

/** POST /api/user/profile-completion/alternate-phone/send-otp — body: { phone } */
export const altSendOtp = wrap(async (req, res, userId) => {
  const data = await sendAlternatePhoneOtp(userId, String(req.body?.phone || ""));
  res.json({ success: true, data });
});

/** POST /api/user/profile-completion/alternate-phone/verify — body: { phone, otp } */
export const altVerifyOtp = wrap(async (req, res, userId) => {
  const data = await verifyAlternatePhoneOtp(userId, String(req.body?.phone || ""), String(req.body?.otp || ""));
  res.json({ success: true, data });
});

/** DELETE /api/user/profile-completion/alternate-phone */
export const altRemove = wrap(async (_req, res, userId) => {
  const data = await removeAlternatePhone(userId);
  res.json({ success: true, data });
});
