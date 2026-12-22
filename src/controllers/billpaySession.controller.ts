import { Request, Response } from "express";
import { asyncHandler } from "../utils/asyncHandler";
import { AUTH_ERRORS } from "../constants/errors";
import { fetchCardBillWithPolicy, listCardBills, setAutoFetchConsent } from "../services/cardBillCache.service";
import { attachNameFromCardBill } from "../services/profileCompletion.service";
import {
  createBillpaySessionService,
} from "../services/billpaySession.service";

// POST /api/bbps/session — returns a one-time Setu BillPay link for the logged-in user.
export const createBillpaySession = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) {
    res.status(401).json({ success: false, error: AUTH_ERRORS.UNAUTHORIZED });
    return;
  }

  try {
    const { link, sessionId } = await createBillpaySessionService(userId, req.body ?? {});
    res.status(200).json({ success: true, link, sessionId });
  } catch (err: any) {
    // Known service errors (400/404/502) carry a status + code; anything else goes to errorHandler.
    if (typeof err?.status === "number" && typeof err?.code === "string") {
      res.status(err.status).json({
        success: false,
        error: err.message,
        code: err.code,
        ...(err.traceId ? { traceId: err.traceId } : {}),
      });
      return;
    }
    throw err;
  }
});

// GET /api/bbps/card-bills — cached bills + eligibility per card (never calls Setu).
export const getCardBillsController = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) {
    res.status(401).json({ success: false, error: AUTH_ERRORS.UNAUTHORIZED });
    return;
  }
  res.status(200).json({ success: true, ...(await listCardBills(userId)) });
});

// POST /api/bbps/fetch-card-bill — direct headless Bharat Connect bill fetch for a credit card.
export const fetchCardBillController = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) {
    res.status(401).json({ success: false, error: AUTH_ERRORS.UNAUTHORIZED });
    return;
  }

  try {
    const reason = req.body?.reason ?? "MANUAL";
    if (reason === "BACKGROUND") {
      res.status(403).json({ success: false, error: "Background bill fetch is disabled", code: "BACKGROUND_FETCH_DISABLED" });
      return;
    }
    // There is no manual fetch: MANUAL is treated like ADD_CARD (served from the cached cycle bill when one exists).
    const out = await fetchCardBillWithPolicy(userId, req.body, "ADD_CARD");
    const result = out.result;
    res.status(200).json({ success: true, ...result, bill: out.bill, cached: out.cached, eligibility: out.eligibility });
    // Onboarding: take the cardholder name from this response.
    // Runs after the response is sent and never affects the bill fetch.
    attachNameFromCardBill(userId, (result as any)?.customerName).catch((e: any) =>
      console.error(`[KYC] Could not attach card name for user ${userId}: ${e?.message}`)
    );
  } catch (err: any) {
    if (typeof err?.status === "number" && typeof err?.code === "string") {
      res.status(err.status).json({
        success: false,
        error: err.message,
        code: err.code,
      });
      return;
    }
    throw err;
  }
});

// PATCH /api/bbps/card-bills/auto-fetch { cardKey, enabled } — consent for automatic once-per-cycle bill fetch.
export const setAutoFetchConsentController = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) {
    res.status(401).json({ success: false, error: AUTH_ERRORS.UNAUTHORIZED });
    return;
  }
  const { cardKey, enabled } = req.body ?? {};
  if (typeof cardKey !== "string" || !cardKey || cardKey.length > 160 || typeof enabled !== "boolean") {
    res.status(400).json({ success: false, code: "INVALID_INPUT" });
    return;
  }
  const ok = await setAutoFetchConsent(userId, cardKey, enabled);
  res.status(ok ? 200 : 404).json({ success: ok, ...(ok ? {} : { code: "CARD_NOT_FOUND" }) });
});
