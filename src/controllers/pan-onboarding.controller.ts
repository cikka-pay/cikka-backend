import { Request, Response } from "express";
import { prisma } from "../config/prisma";
import { asyncHandler } from "../utils/asyncHandler";
import { attachNameFromCardBill, recordPanSubmission, MAX_PAN_ATTEMPTS, PanAttemptsExhaustedError } from "../kyc/kycService";
import { checkPanForm, hashPan, maskPan, PAN_ERROR_MESSAGES } from "../utils/panValidation";

/**
 * In-memory limiter for failed PAN submissions (spec §7: max 5 failed attempts / 10 min,
 * per user and per IP) — slows down enumeration of which PANs are already registered.
 */
const FAIL_WINDOW_MS = 10 * 60 * 1000;
const MAX_FAILS = 5;
const failures = new Map<string, number[]>();

const recentFailures = (key: string, now: number) => {
  const list = (failures.get(key) || []).filter((t) => now - t < FAIL_WINDOW_MS);
  failures.set(key, list);
  return list;
};

const recordFailure = (keys: string[], now: number) => {
  for (const key of keys) recentFailures(key, now).push(now);
};

/**
 * POST /api/kyc/submit-pan
 * Body: { dob: "DD/MM/YYYY", pan } (firstName/lastName optional — the name normally arrives
 * later from the first card bill fetch, see attachNameFromCardBill)
 * Local 0ms PAN gate (format, individual, surname initial, 0000, duplicate) + DOB (21+).
 * Does NOT call any paid PAN API and does NOT touch rewards/wallet.
 */
export const submitPan = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) {
    res.status(401).json({ success: false, message: "Please log in again to continue." });
    return;
  }

  const now = Date.now();
  const ip = String(req.ip || req.headers["x-forwarded-for"] || "unknown");
  const keys = [`u:${userId}`, `ip:${ip}`];
  if (keys.some((k) => recentFailures(k, now).length >= MAX_FAILS)) {
    res.status(429).json({
      success: false,
      errorCode: "TOO_MANY_ATTEMPTS",
      message: "Too many attempts. Please wait 10 minutes and try again.",
    });
    return;
  }

  const { firstName, lastName, dob, pan } = req.body || {};
  const checked = checkPanForm({ firstName, lastName, dob, pan });
  if (!checked.ok) {
    recordFailure(keys, now);
    res.status(400).json({ success: false, errorCode: checked.errorCode, field: checked.field, message: checked.message });
    return;
  }

  const { value, riskFlag, riskReasons } = checked;
  const panHash = hashPan(value.pan);

  // Rule 5: the same PAN may not be linked to another account.
  const existing = await prisma.user.findFirst({
    where: { panHash, NOT: { id: userId } },
    select: { id: true },
  });
  if (existing) {
    recordFailure(keys, now);
    console.warn(`[PAN] Duplicate PAN attempt ${maskPan(value.pan)} by user ${userId}`);
    res.status(409).json({
      success: false,
      errorCode: "PAN_ALREADY_REGISTERED",
      field: "pan",
      message: PAN_ERROR_MESSAGES.PAN_ALREADY_REGISTERED,
    });
    return;
  }

  // A PAN, once saved, is locked to the account. A DIFFERENT PAN is only accepted when KYC ops
  // asked for a re-submission (ACTION_REQUIRED) and attempts remain. Same PAN = idempotent.
  const me = await prisma.user.findUnique({ where: { id: userId }, select: { panHash: true } });
  if (me?.panHash && me.panHash !== panHash) {
    const latest = await prisma.panSubmission.findFirst({
      where: { userId },
      orderBy: { submittedAt: "desc" },
      select: { status: true },
    });
    const attemptsUsed = await prisma.panSubmission.count({ where: { userId } });
    if (latest?.status !== "ACTION_REQUIRED" || attemptsUsed >= MAX_PAN_ATTEMPTS) {
      recordFailure(keys, now);
      res.status(409).json({
        success: false,
        errorCode: attemptsUsed >= MAX_PAN_ATTEMPTS ? "PAN_ATTEMPTS_EXHAUSTED" : "PAN_ALREADY_SAVED",
        field: "pan",
        message:
          attemptsUsed >= MAX_PAN_ATTEMPTS
            ? "You have used all PAN attempts. Please contact Cikka support."
            : "A PAN is already saved on your account. Contact Cikka support to change it.",
      });
      return;
    }
  }

  const hasName = Boolean(value.lastName);
  const nameData = hasName
    ? { firstName: value.firstName, lastName: value.lastName, name: `${value.firstName} ${value.lastName}` }
    : {};
  try {
    const user = await prisma.user.update({
      where: { id: userId },
      data: {
        ...nameData,
        dateOfBirth: value.dateOfBirth,
        panNumber: value.pan, // encrypted at rest by the Prisma field-encryption extension
        panHash,
        panVerified: true, // passed the local onboarding gate (same meaning the app already relies on)
        panRiskFlag: riskFlag,
        panRiskReasons: riskReasons.length ? riskReasons : undefined,
      },
      select: { id: true, name: true, firstName: true, lastName: true, panVerified: true },
    });

    // Queue for the KYC Operations Portal (IST batch → TRACES export). Never blocks onboarding.
    try {
      await recordPanSubmission({
        userId,
        firstName: value.firstName || "",
        lastName: value.lastName || "",
        dateOfBirth: value.dateOfBirth,
        pan: value.pan,
        panHash,
        riskFlag,
        riskReasons,
      });
    } catch (e: any) {
      if (e instanceof PanAttemptsExhaustedError) {
        res.status(409).json({
          success: false,
          errorCode: "PAN_ATTEMPTS_EXHAUSTED",
          field: "pan",
          message: "You have used all PAN attempts. Please contact Cikka support.",
        });
        return;
      }
      console.error(`[PAN] Failed to queue KYC submission for user ${userId}: ${e?.message}`);
    }

    if (riskFlag) {
      console.warn(`[PAN] Risk-flagged PAN ${maskPan(value.pan)} for user ${userId}: ${riskReasons.join(",")}`);
    }

    res.status(200).json({
      success: true,
      message: "PAN details saved",
      data: {
        name: user.name,
        firstName: user.firstName,
        lastName: user.lastName,
        panVerified: user.panVerified,
        panMasked: maskPan(value.pan),
        category: "INDIVIDUAL",
      },
    });
  } catch (err: any) {
    // Unique index race: another account saved the same PAN a moment ago.
    if (err?.code === "P2002") {
      recordFailure(keys, now);
      res.status(409).json({
        success: false,
        errorCode: "PAN_ALREADY_REGISTERED",
        field: "pan",
        message: PAN_ERROR_MESSAGES.PAN_ALREADY_REGISTERED,
      });
      return;
    }
    throw err;
  }
});

/**
 * POST /api/kyc/attach-name
 * Body: { name } — the cardholder name returned by the first card's Setu bill fetch (the app
 * fetches through the headless Setu WebView, so the backend never sees that response).
 * Only fills a PAN submission that is still waiting for a name; otherwise a no-op.
 */
export const attachCardName = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) {
    res.status(401).json({ success: false, message: "Please log in again to continue." });
    return;
  }
  const name = String(req.body?.name || "").trim().slice(0, 80);
  if (!name || /^cikka member$/i.test(name)) {
    res.status(400).json({ success: false, message: "Name is required." });
    return;
  }
  const attached = await attachNameFromCardBill(userId, name);
  res.status(200).json({ success: true, attached });
});
