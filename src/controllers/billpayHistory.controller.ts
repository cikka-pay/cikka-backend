import { Request, Response } from "express";
import { asyncHandler } from "../utils/asyncHandler";
import { createBbpsRewardHold } from "../services/rewardHold.service";
import { getBillpayBySession, getBillpayHistoryItem, listBillpayHistory } from "../services/billpayHistory.service";

// GET /api/bbps/history — last 50 bill payments of the caller
export const getBillpayHistory = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) {
    res.status(401).json({ success: false, error: "Authentication required" });
    return;
  }
  const history = await listBillpayHistory(userId);
  res.status(200).json({ success: true, history });
});

// GET /api/bbps/history/:id — one bill payment; 404 if it isn't the caller's
export const getBillpayHistoryById = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) {
    res.status(401).json({ success: false, error: "Authentication required" });
    return;
  }
  const item = await getBillpayHistoryItem(userId, String(req.params.id));
  if (!item) {
    res.status(404).json({ success: false, error: "Bill payment not found" });
    return;
  }
  res.status(200).json({ success: true, payment: item });
});

// GET /api/bbps/session/:sessionId/status — webhook-recorded status of the caller's payment in
// that Setu session. `payment: null` while the webhook hasn't arrived yet (app keeps waiting).
export const getBillpaySessionStatus = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) {
    res.status(401).json({ success: false, error: "Authentication required" });
    return;
  }
  const sessionId = String(req.params.sessionId || "").trim();
  if (!sessionId || sessionId.length > 128) {
    res.status(400).json({ success: false, error: "Invalid sessionId" });
    return;
  }
  const payment = await getBillpayBySession(userId, sessionId);
  res.set("Cache-Control", "no-store");
  res.status(200).json({ success: true, payment });
});

// POST /api/bbps/rewards/hold — the app saw Setu's success page: show this payment's rewards in the
// wallet right away, held (not spendable) until Setu's webhook confirms the payment.
export const createBillpayRewardHold = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) {
    res.status(401).json({ success: false, error: "Authentication required" });
    return;
  }
  const body = req.body || {};
  const sessionId = String(body.sessionId || "").trim();
  const amount = Number(body.amount);
  if (!sessionId || sessionId.length > 128 || !Number.isFinite(amount) || amount <= 0) {
    res.status(400).json({ success: false, error: "Invalid hold request" });
    return;
  }
  const s = (v: unknown, max = 160) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
  const hold = await createBbpsRewardHold(userId, {
    sessionId,
    amount,
    billerName: s(body.billerName),
    category: s(body.category, 80),
    billerId: s(body.billerId, 80),
    mobileNumber: s(body.mobileNumber, 20),
  });
  res.set("Cache-Control", "no-store");
  res.status(200).json({
    success: true,
    hold: {
      status: hold.status,
      ciPoints: hold.points,
      cashback: Number((hold.cashPaise / 100).toFixed(2)),
      showPopup: hold.showPopup,
    },
  });
});
