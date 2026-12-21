import { Router, Request, Response } from "express";
import { z } from "zod";
import { createRateLimiter } from "../middleware/rateLimit.middleware";
import { asyncHandler } from "../utils/asyncHandler";
import { normalizePhone } from "../utils/phone";
import {
  DeletionError, sendDeletionOtp, verifyDeletionOtp, verifyDeletionToken,
  getDeletionSummary, requestDeletion, cancelDeletion,
} from "../services/accountDeletion.service";

/**
 * Public routes behind cikka.club/delete-account. Auth is a short-lived token issued only after
 * an OTP check (not a login JWT). Mounted at /api/account-deletion.
 */
const router = Router();

const phoneOf = (req: Request) => {
  try { return normalizePhone(String(req.body?.phone || "")).phone; } catch { return null; }
};
/** Dev test number 1111111111 skips throttling outside production so the flow can be tested repeatedly. */
const isDevTestPhone = (p: string | null) => !!p && process.env.NODE_ENV !== "production" && p.replace(/\D/g, "").endsWith("1111111111");
const ipLimit = createRateLimiter({ windowMs: 10 * 60_000, max: 15, key: (r) => (isDevTestPhone(phoneOf(r)) ? null : `ip:${r.ip}`) });
const otpPhoneLimit = createRateLimiter({ windowMs: 10 * 60_000, max: 3, key: (r) => { const p = phoneOf(r); return p && !isDevTestPhone(p) ? `otp:${p}` : null; } });
const verifyPhoneLimit = createRateLimiter({ windowMs: 10 * 60_000, max: 8, key: (r) => { const p = phoneOf(r); return p && !isDevTestPhone(p) ? `verify:${p}` : null; } });

const phoneBody = z.object({ phone: z.string().min(10).max(16) });
const verifyBody = phoneBody.extend({ otp: z.string().regex(/^\d{6}$/) });

function userIdFrom(req: Request): string {
  const [scheme, token] = String(req.headers.authorization || "").split(" ");
  if (scheme !== "Bearer" || !token) throw new DeletionError("Please verify your number first.", 401);
  return verifyDeletionToken(token);
}

const wrap = (fn: (req: Request, res: Response) => Promise<void>) =>
  asyncHandler(async (req, res) => {
    try {
      await fn(req, res);
    } catch (err: any) {
      if (err instanceof DeletionError) { res.status(err.status).json({ success: false, error: err.message }); return; }
      throw err;
    }
  });

router.post("/send-otp", ipLimit, otpPhoneLimit, wrap(async (req, res) => {
  const { phone } = phoneBody.parse(req.body);
  await sendDeletionOtp(phone);
  // Same answer whether or not the number has an account.
  res.json({ success: true, message: "If this number has a Cikka account, an OTP has been sent." });
}));

router.post("/verify-otp", ipLimit, verifyPhoneLimit, wrap(async (req, res) => {
  const { phone, otp } = verifyBody.parse(req.body);
  res.json({ success: true, ...(await verifyDeletionOtp(phone, otp)) });
}));

router.get("/summary", ipLimit, wrap(async (req, res) => {
  res.json({ success: true, ...(await getDeletionSummary(userIdFrom(req))) });
}));

router.post("/confirm", ipLimit, wrap(async (req, res) => {
  const userId = userIdFrom(req);
  if (String(req.body?.confirmText || "").trim() !== "DELETE") {
    throw new DeletionError('Type DELETE to confirm.');
  }
  res.json({ success: true, ...(await requestDeletion(userId)) });
}));

router.post("/cancel", ipLimit, wrap(async (req, res) => {
  res.json({ success: true, ...(await cancelDeletion(userIdFrom(req))) });
}));

export default router;
