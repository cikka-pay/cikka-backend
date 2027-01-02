/**
 * billpayWebhook.controller.ts — POST /api/webhooks/setu/billpay (spec 002).
 *
 * Auth: `X-BILL-WEBHOOK-API-KEY` header, constant-time compare. Missing/wrong key, or no
 * key configured on our side → 401 (in every environment).
 * Responses: 200 {status:"acknowledged"} / 200 {status:"duplicate"}; 500 when processing
 * failed after the event was stored (Setu retries; the retry reprocesses that event).
 */

import { Request, Response } from "express";
import crypto from "crypto";
import {
  BillpayWebhookPayload,
  getBillpayWebhookApiKey,
  handleBillpayWebhook,
  verifyBillpayWebhookApiKey,
} from "../services/billpayWebhook.service";

/**
 * Optional body signature. Setu's docs available to us only describe the shared API key, so the HMAC
 * is enforced only when SETU_BILLPAY_WEBHOOK_HMAC_SECRET is set: hex HMAC-SHA256 of the raw body in
 * the header named by SETU_BILLPAY_WEBHOOK_SIGNATURE_HEADER (default X-SETU-SIGNATURE). If
 * SETU_BILLPAY_WEBHOOK_TIMESTAMP_HEADER is set, deliveries older than 5 minutes are rejected (replay window).
 * Without a secret: shared key + event dedupe only (documented limitation).
 */
export function verifyBillpayWebhookSignature(req: Request): boolean {
  const secret = process.env.SETU_BILLPAY_WEBHOOK_HMAC_SECRET?.trim();
  if (!secret) return true;
  const header = process.env.SETU_BILLPAY_WEBHOOK_SIGNATURE_HEADER?.trim() || "X-SETU-SIGNATURE";
  const provided = String(req.get(header) || "").trim().replace(/^sha256=/i, "");
  const raw: Buffer | undefined = (req as any).rawBody;
  if (!provided || !raw) return false;
  const expected = crypto.createHmac("sha256", secret).update(raw).digest("hex");
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  const tsHeader = process.env.SETU_BILLPAY_WEBHOOK_TIMESTAMP_HEADER?.trim();
  if (tsHeader) {
    const t = Number(req.get(tsHeader));
    const ms = t > 1e12 ? t : t * 1000;
    if (!Number.isFinite(ms) || Math.abs(Date.now() - ms) > 5 * 60 * 1000) return false;
  }
  return true;
}

export async function receiveBillpayWebhook(req: Request, res: Response): Promise<void> {
  if (!getBillpayWebhookApiKey()) {
    console.error("[BillPay webhook] SETU_BILLPAY_WEBHOOK_API_KEY is not configured — rejecting delivery");
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  const providedKey = req.get("X-BILL-WEBHOOK-API-KEY");
  if (!verifyBillpayWebhookApiKey(providedKey)) {
    // Never log the key itself: only whether one was sent.
    console.warn(`[BillPay webhook] Rejected: X-BILL-WEBHOOK-API-KEY ${providedKey ? "does not match" : "missing"}`);
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  if (!verifyBillpayWebhookSignature(req)) {
    console.warn("[BillPay webhook] Rejected: body signature or timestamp check failed");
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const body = req.body as unknown;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    res.status(400).json({ error: "Invalid payload" });
    return;
  }
  const event = (body as Record<string, unknown>).event;
  if (typeof event !== "string" || event.trim() === "") {
    res.status(400).json({ error: "Missing event" });
    return;
  }

  try {
    const result = await handleBillpayWebhook({ ...(body as Record<string, unknown>), event: event.trim() } as BillpayWebhookPayload);
    res.status(200).json(result);
  } catch (err) {
    console.error("[BillPay webhook] Processing failed:", err instanceof Error ? err.message : err);
    res.status(500).json({ status: "error" });
  }
}
