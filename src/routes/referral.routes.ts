import { Router } from "express";
import { z } from "zod";
import { requireUserAuth } from "../middleware/auth.middleware";
import { asyncHandler } from "../utils/asyncHandler";
import { createRateLimiter } from "../middleware/rateLimit.middleware";
import { applyReferralCode, getReferralSummary } from "../services/referral.service";

const router = Router();
router.use(requireUserAuth);

// GET /api/referral/summary
router.get("/summary", asyncHandler(async (req, res) => {
  res.json(await getReferralSummary(req.user!.id));
}));

// Per user 5/hour; per IP 20/hour (shared NATs). Every attempt counts.
const RL_BODY = { success: false, status: "RATE_LIMITED", error: "Too many attempts. Please try again later." };
const applyPerUser = createRateLimiter({ windowMs: 3_600_000, max: 5, key: (req) => (req.user?.id ? `u:${req.user.id}` : null), body: RL_BODY });
const applyPerIp = createRateLimiter({ windowMs: 3_600_000, max: 20, key: (req) => (req.ip ? `ip:${req.ip}` : null), body: RL_BODY });

// POST /api/referral/apply { code } — same new-user gate as OTP-time attribution.
// Failures that depend on the code (unknown, self, abuse, cycle) share ONE response so codes cannot be probed.
router.post("/apply", applyPerUser, applyPerIp, asyncHandler(async (req, res) => {
  const parsed = z.object({ code: z.string().trim().min(1).max(32) }).safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ success: false, status: "INVALID", error: "This referral code can't be applied." }); return; }
  const out = await applyReferralCode(req.user!.id, parsed.data.code, {
    deviceId: String(req.headers["x-device-id"] || "").trim().slice(0, 128) || null,
    ip: req.ip || null,
  });
  if (out.status === "APPLIED") { res.status(200).json({ success: true, status: "APPLIED" }); return; }
  if (out.status === "ALREADY_REFERRED" || out.status === "NOT_ELIGIBLE") {
    res.status(409).json({ success: false, status: out.status });
    return;
  }
  res.status(400).json({ success: false, status: "INVALID", error: "This referral code can't be applied." });
}));

export default router;
