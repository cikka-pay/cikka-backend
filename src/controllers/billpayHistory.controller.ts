import crypto from "crypto";
import { Request, Response } from "express";
import { asyncHandler } from "../utils/asyncHandler";
import {
  getBillpayHistoryItem,
  listBillpayHistory,
  recordBillpayReceipt,
} from "../services/billpayHistory.service";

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

// POST /api/bbps/history — save a verified Setu payment receipt for the caller
export const postBillpayHistory = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) {
    res.status(401).json({ success: false, error: "Authentication required" });
    return;
  }
  const amountNum = Number(req.body?.amountPaid ?? req.body?.amount ?? 0);
  if (!Number.isFinite(amountNum) || amountNum <= 0) {
    res.status(400).json({ success: false, error: "Valid amountPaid is required" });
    return;
  }
  const payment = await recordBillpayReceipt(userId, {
    bbpsTxnId: typeof req.body?.bbpsTxnId === "string" ? req.body.bbpsTxnId : undefined,
    billerId: typeof req.body?.billerId === "string" ? req.body.billerId : undefined,
    billerName: typeof req.body?.billerName === "string" ? req.body.billerName : undefined,
    category: typeof req.body?.category === "string" ? req.body.category : undefined,
    amountPaid: amountNum,
    billAmount: req.body?.billAmount != null ? Number(req.body.billAmount) : undefined,
    status: typeof req.body?.status === "string" ? req.body.status : undefined,
    errorCode: typeof req.body?.errorCode === "string" ? req.body.errorCode : undefined,
    errorMessage: typeof req.body?.errorMessage === "string" ? req.body.errorMessage : undefined,
    paidOn: typeof req.body?.paidOn === "string" ? req.body.paidOn : undefined,
    customerName: typeof req.body?.customerName === "string" ? req.body.customerName : undefined,
    paidVia: typeof req.body?.paidVia === "string" ? req.body.paidVia : undefined,
    mobileNumber: typeof req.body?.mobileNumber === "string" ? req.body.mobileNumber : undefined,
  });
  res.status(201).json({ success: true, payment, rewards: payment.rewards ?? null });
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

const tempReceiptPdfStore = new Map<string, { buf: Buffer; filename: string; expiresAt: number }>();

const pruneTempReceiptPdfs = () => {
  const now = Date.now();
  for (const [k, v] of tempReceiptPdfStore.entries()) {
    if (v.expiresAt <= now) tempReceiptPdfStore.delete(k);
  }
  while (tempReceiptPdfStore.size > 50) {
    const oldest = tempReceiptPdfStore.keys().next().value;
    if (!oldest) break;
    tempReceiptPdfStore.delete(oldest);
  }
};

// POST /api/bbps/receipt-pdf — temporarily host a Setu blob PDF so mobile OS browser can download it
export const postReceiptPdfRelay = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) {
    res.status(401).json({ success: false, error: "Authentication required" });
    return;
  }
  const rawBase64 = typeof req.body?.base64 === "string" ? req.body.base64.trim() : "";
  const cleaned = rawBase64.replace(/^data:application\/pdf;base64,/i, "");
  if (!cleaned || cleaned.length > 7_000_000) {
    res.status(400).json({ success: false, error: "Invalid PDF payload" });
    return;
  }
  const buf = Buffer.from(cleaned, "base64");
  if (buf.length < 100 || buf.subarray(0, 4).toString("ascii") !== "%PDF") {
    res.status(400).json({ success: false, error: "Payload is not a valid PDF" });
    return;
  }
  pruneTempReceiptPdfs();
  const safeName =
    typeof req.body?.filename === "string" && req.body.filename.trim()
      ? req.body.filename.replace(/[^a-zA-Z0-9._-]/g, "_")
      : "CikkaPay-Receipt.pdf";
  const filename = safeName.toLowerCase().endsWith(".pdf") ? safeName : `${safeName}.pdf`;
  const token = crypto.randomBytes(18).toString("hex");
  tempReceiptPdfStore.set(token, { buf, filename, expiresAt: Date.now() + 10 * 60 * 1000 });
  res.status(201).json({ success: true, token });
});

// GET /api/bbps/receipt-pdf/:token — streams the Setu PDF with attachment disposition
export const getReceiptPdfRelay = asyncHandler(async (req: Request, res: Response) => {
  pruneTempReceiptPdfs();
  const token = String(req.params.token || "").trim();
  const entry = tempReceiptPdfStore.get(token);
  if (!entry) {
    res.status(404).send("Receipt expired or not found");
    return;
  }
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${entry.filename}"`);
  res.setHeader("Content-Length", String(entry.buf.length));
  res.status(200).send(entry.buf);
});
