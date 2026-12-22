import { prisma } from "../config/prisma";
import { razorpayService } from "./razorpay.service";

const TOKENIZE_VERIFY_AMOUNT_PAISE = 100;
const MAX_ATTEMPTS = 8;
// 1 min, 5 min, 15 min, 1 h, 3 h, 6 h, 12 h
const BACKOFF_MINUTES = [1, 5, 15, 60, 180, 360, 720];

const alreadyRefunded = (msg?: string) => /already.*refund|fully refunded/i.test(msg || "");

/**
 * Refunds the Rs 1 verification charge exactly once. The attempt is stored first, so a failure is
 * retried by the cron instead of leaving the buyer charged. Safe to call again for the same payment.
 */
export async function refundTokenizeCharge(paymentId: string, userId: string): Promise<{ success: boolean; error?: string }> {
  const row = await prisma.tokenizeRefund.upsert({
    where: { paymentId },
    create: { paymentId, userId },
    update: {},
  });
  if (row.status === "REFUNDED") return { success: true };
  return attemptRefund(paymentId, row.attempts);
}

async function attemptRefund(paymentId: string, prevAttempts: number): Promise<{ success: boolean; error?: string }> {
  // Manual-capture accounts leave the Rs 1 "authorized"; a refund needs it captured. Failure here just
  // falls through to the refund, whose error is recorded and retried.
  await razorpayService.captureIfAuthorized(paymentId).catch((e: any) => console.warn(`[Tokenize] capture before refund failed: ${e?.error?.description || e?.message}`));
  const res = await razorpayService
    .refundPayment(paymentId, TOKENIZE_VERIFY_AMOUNT_PAISE, { purpose: "CARD_TOKENIZE_VERIFY" })
    .catch((e: any) => ({ success: false, error: e?.message as string | undefined } as any));
  const attempts = prevAttempts + 1;
  if (res?.success || alreadyRefunded(res?.error)) {
    await prisma.tokenizeRefund.update({
      where: { paymentId },
      data: { status: "REFUNDED", attempts, refundId: res?.refundId ?? null, lastError: null },
    });
    return { success: true };
  }
  const exhausted = attempts >= MAX_ATTEMPTS;
  const wait = BACKOFF_MINUTES[Math.min(attempts - 1, BACKOFF_MINUTES.length - 1)];
  await prisma.tokenizeRefund.update({
    where: { paymentId },
    data: {
      status: exhausted ? "FAILED" : "PENDING",
      attempts,
      lastError: String(res?.error || "unknown").slice(0, 500),
      nextAttemptAt: new Date(Date.now() + wait * 60_000),
    },
  });
  if (exhausted) console.error(`[Tokenize][ALERT] ₹1 refund for ${paymentId} failed ${attempts} times; needs manual refund.`);
  return { success: false, error: res?.error };
}

/** Cron: retry refunds that failed (or were interrupted before they ran). */
export async function retryPendingTokenizeRefunds(): Promise<{ checked: number; refunded: number }> {
  const due = await prisma.tokenizeRefund.findMany({
    where: { status: "PENDING", nextAttemptAt: { lte: new Date() } },
    orderBy: { nextAttemptAt: "asc" },
    take: 50,
  });
  let refunded = 0;
  for (const r of due) {
    const out = await attemptRefund(r.paymentId, r.attempts);
    if (out.success) refunded++;
  }
  return { checked: due.length, refunded };
}
