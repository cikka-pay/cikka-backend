import { Request, Response } from "express";
import { asyncHandler } from "../utils/asyncHandler";
import { AUTH_ERRORS } from "../constants/errors";
import { attachNameFromCardBill } from "../kyc/kycService";
import {
  createBillpaySessionService,
  fetchCardBillService,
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

// POST /api/bbps/fetch-card-bill — direct headless Bharat Connect bill fetch for a credit card.
export const fetchCardBillController = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) {
    res.status(401).json({ success: false, error: AUTH_ERRORS.UNAUTHORIZED });
    return;
  }

  try {
    const result = await fetchCardBillService(userId, req.body);
    res.status(200).json({ success: true, ...result });
    // KYC: the PAN step no longer asks for a name — take the cardholder name from this response.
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
