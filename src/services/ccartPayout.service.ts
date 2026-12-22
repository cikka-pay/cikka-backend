import { prisma } from "../config/prisma";
import { config } from "../config/env";
import { razorpayRouteService, usableLinkedAccountId } from "./razorpayRoute.service";
import { RewardsCalcService } from "./rewardsCalc.service";

export const CCART_CATEGORY = "Rewards Store Redemption";
export const CCART_CUSTOMER_FEE = 11.79; // GST-inclusive platform fee paid by the buyer via Razorpay
const GST_RATE = 0.18;

const round2 = (n: number) => Math.round(n * 100) / 100;

export type CcartTransferStatus = "ON_HOLD" | "SETTLED" | "PENDING_TRANSFER" | "FAILED";

export interface PayoutOutcome {
  transferStatus: CcartTransferStatus;
  transferId?: string;
  error?: string;
  holdUntil?: Date;
}

export const ccartReferenceKey = (orderNumber: string) => `ccart:${orderNumber}`;

/**
 * Pure mapping of "what happened" to an honest transferStatus.
 *  - not attempted / manual mode / no account / zero amount -> PENDING_TRANSFER
 *  - attempt threw or returned success:false              -> FAILED (error kept)
 *  - transfer id + held                                   -> ON_HOLD
 *  - transfer id + not held                               -> SETTLED
 */
export function resolvePayoutOutcome(input: {
  attempted: boolean;
  result?: { success?: boolean; transferId?: string; onHold?: boolean; holdUntil?: Date; error?: string } | null;
  thrown?: string;
}): PayoutOutcome {
  if (input.thrown) return { transferStatus: "FAILED", error: input.thrown };
  if (!input.attempted || !input.result) return { transferStatus: "PENDING_TRANSFER" };
  const r = input.result;
  if (!r.success || !r.transferId) return { transferStatus: "FAILED", error: r.error || "Transfer was not created" };
  return { transferStatus: r.onHold ? "ON_HOLD" : "SETTLED", transferId: r.transferId, holdUntil: r.holdUntil };
}

/** Try to pay the seller from Cikka's own balance. Never throws; returns the honest outcome. */
export async function attemptCcartTransfer(p: {
  orderNumber: string;
  rzpAccountId?: string | null;
  netPayable: number;
  holdUntil?: Date | null;
  notes?: Record<string, string>;
}): Promise<PayoutOutcome> {
  const amountInPaise = Math.round(p.netPayable * 100);
  if (config.ccartPayoutMode !== "DIRECT_TRANSFER" || !p.rzpAccountId || amountInPaise <= 0) {
    return resolvePayoutOutcome({ attempted: false });
  }
  try {
    const result = await razorpayRouteService.createDirectTransfer({
      sellerAccountId: p.rzpAccountId,
      amountInPaise,
      referenceKey: ccartReferenceKey(p.orderNumber),
      // No delivery yet -> hold with no date (startDeliveryHold sets delivery + T+N). Delivered -> use stored date.
      holdUntilDelivered: !p.holdUntil,
      holdUntil: p.holdUntil || undefined,
      notes: { ...(p.notes || {}), fundingSource: "CIKKA_OWN_BALANCE", orderNumber: p.orderNumber },
    });
    return resolvePayoutOutcome({ attempted: true, result });
  } catch (e: any) {
    return resolvePayoutOutcome({ attempted: true, thrown: e?.message || String(e) });
  }
}

/**
 * Per-redemption cost ledger (all rupees). Assumptions:
 *  - sellerPayout / shippingCostEstimate are Cikka-funded; the buyer's fee does not cover them.
 *  - razorpayFee / razorpayTax are the real values on the Rs11.79 payment when Razorpay returned them, else null (treated as 0).
 *  - routeFee (+18% GST) is an ESTIMATE on the direct transfer (CCART_ROUTE_FEE_PERCENT).
 *  - netCostToCikka = sellerPayout + shipping + razorpayFee + razorpayTax - 11.79 (gross, GST-inclusive, as specified).
 *    11.79 includes 18% GST (customerFeeGst) that Cikka owes the government and Razorpay tax is usually claimable
 *    as ITC, so netCostExGst (using the 9.99 base and excluding razorpayTax) is also provided.
 *  - couponOutflow = the rupee value of the points burned (points / 6), i.e. what an equivalent coupon would cost.
 */
export function buildCostLedger(p: {
  sellerPayout: number;
  shippingCostEstimate: number;
  pointsBurned: number;
  customerFeePaid: number; // 11.79 for the first seller of a cart, 0 for the others
  razorpayFee?: number | null;
  razorpayTax?: number | null;
}) {
  const fee = p.razorpayFee ?? 0;
  const tax = p.razorpayTax ?? 0;
  const routeFee = round2((p.sellerPayout * (config.ccartRouteFeePercent || 0)) / 100);
  const routeFeeTax = round2(routeFee * GST_RATE);
  const customerFeeBase = round2(p.customerFeePaid / (1 + GST_RATE));
  const customerFeeGst = round2(p.customerFeePaid - customerFeeBase);
  return {
    sellerPayout: round2(p.sellerPayout),
    shippingCostEstimate: round2(p.shippingCostEstimate),
    razorpayFee: p.razorpayFee ?? null,
    razorpayTax: p.razorpayTax ?? null,
    routeFeeEstimate: routeFee,
    routeFeeTaxEstimate: routeFeeTax,
    customerFeePaid: p.customerFeePaid,
    customerFeeBase,
    customerFeeGst,
    couponOutflow: round2(p.pointsBurned / RewardsCalcService.CI_POINTS_PER_RUPEE),
    netCostToCikka: round2(p.sellerPayout + p.shippingCostEstimate + fee + tax + routeFee + routeFeeTax - p.customerFeePaid),
    netCostExGst: round2(p.sellerPayout + p.shippingCostEstimate + fee + routeFee - customerFeeBase),
  };
}

// ---------------------------------------------------------------------------------------------
// Retry job
// ---------------------------------------------------------------------------------------------

export interface PayoutState {
  attempts: number;
  lastAttemptAt?: string;
  nextAttemptAt?: string;
  lastError?: string;
  exhausted?: boolean;
}

/** Exponential backoff: base * 2^(attempts-1) minutes, capped at 24h. */
export function nextBackoff(attempts: number, now = new Date()): Date {
  const minutes = Math.min((config.ccartPayoutBackoffMinutes || 15) * 2 ** Math.max(0, attempts - 1), 24 * 60);
  return new Date(now.getTime() + minutes * 60000);
}

/** Decide a single settlement's retry result into the DB patch (pure, testable). */
export function applyRetryOutcome(prev: PayoutState | undefined, outcome: PayoutOutcome, now = new Date()) {
  const attempts = (prev?.attempts || 0) + 1;
  const ok = outcome.transferStatus === "ON_HOLD" || outcome.transferStatus === "SETTLED";
  const exhausted = !ok && attempts >= (config.ccartPayoutMaxAttempts || 6);
  const payout: PayoutState = {
    attempts,
    lastAttemptAt: now.toISOString(),
    nextAttemptAt: ok || exhausted ? undefined : nextBackoff(attempts, now).toISOString(),
    lastError: ok ? undefined : outcome.error || prev?.lastError,
    exhausted: exhausted || undefined,
  };
  return { payout, ok, exhausted };
}

let retryRunning = false;

export async function retryPendingCcartPayouts(now = new Date()) {
  const summary = { checked: 0, paid: 0, failed: 0, exhausted: 0, skipped: 0 };
  if (retryRunning) return summary;
  retryRunning = true;
  try {
    const rows = await prisma.settlement.findMany({
      where: {
        category: CCART_CATEGORY,
        razorpayTransferId: null,
        transferStatus: { in: ["PENDING_TRANSFER", "FAILED"] },
      } as any,
      include: { seller: { include: { onboarding: true } } },
      orderBy: { createdAt: "asc" },
      take: 100,
    } as any);

    if (config.ccartPayoutMode !== "DIRECT_TRANSFER") {
      if (rows.length) console.error(`[CCart Payout][ALERT] ${rows.length} C-Cart settlement(s) awaiting MANUAL seller payout (CCART_PAYOUT_MODE=MANUAL).`);
      summary.skipped = rows.length;
      return summary;
    }

    for (const s of rows as any[]) {
      const lb = (s.ledgerBreakdown || {}) as any;
      const prev: PayoutState | undefined = lb.payout;
      if (prev?.exhausted) { summary.skipped++; continue; }
      if (prev?.nextAttemptAt && new Date(prev.nextAttemptAt) > now) { summary.skipped++; continue; }

      // Never pay out for cancelled / returned orders (same rule as the Mall sweep).
      const ord = s.orderId ? await prisma.order.findUnique({ where: { id: s.orderId }, select: { status: true } } as any) : null;
      if (/CANCEL|RETURN|RTO|REFUND/.test(String((ord as any)?.status || "").toUpperCase())) { summary.skipped++; continue; }
      summary.checked++;

      const rzpAccountId = usableLinkedAccountId(s.seller?.razorpayAccountId || s.seller?.onboarding?.razorpayAccountId);
      let outcome: PayoutOutcome;
      if (!rzpAccountId) {
        outcome = { transferStatus: "FAILED", error: "Seller has no Razorpay linked account" };
      } else {
        outcome = await attemptCcartTransfer({
          orderNumber: s.orderNumber,
          rzpAccountId,
          netPayable: Number(s.netPayable),
          holdUntil: s.holdUntil ? new Date(s.holdUntil) : null, // set at delivery by startDeliveryHold
          notes: { redemptionNumber: String(lb.redemptionId || ""), netPayable: String(s.netPayable), retry: "1" },
        });
      }
      const { payout, ok, exhausted } = applyRetryOutcome(prev, outcome, now);
      await prisma.settlement.update({
        where: { id: s.id },
        data: {
          transferStatus: ok ? outcome.transferStatus : "FAILED",
          razorpayTransferId: outcome.transferId || null,
          ...(outcome.transferStatus === "SETTLED" ? { status: "PAID", disbursedAt: now } : {}),
          failureReason: ok ? null : outcome.error || null,
          ledgerBreakdown: { ...lb, payout },
        } as any,
      });
      if (ok) summary.paid++;
      else {
        summary.failed++;
        if (exhausted) {
          summary.exhausted++;
          console.error(`[CCart Payout][ALERT] order ${s.orderNumber}: seller payout of Rs${s.netPayable} FAILED after ${payout.attempts} attempts (${payout.lastError}). Manual action required.`);
          await prisma.notification
            .create({
              data: {
                sellerId: s.sellerId,
                type: "SETTLEMENT",
                title: `Payout delayed: #${s.orderNumber}`,
                body: "Your payout for this reward order could not be transferred automatically. The Cikka team has been alerted.",
                metadata: { orderNumber: s.orderNumber, attempts: payout.attempts },
              } as any,
            })
            .catch(() => {});
        }
      }
    }
    return summary;
  } finally {
    retryRunning = false;
  }
}

/**
 * Mall (non-C-Cart) seller payouts stuck without a Razorpay transfer (seller had no linked account at
 * checkout, or the transfer call failed). Retries with backoff; checks Razorpay first so we never pay twice.
 */
export async function retryPendingMallPayouts(now = new Date()) {
  const summary = { checked: 0, paid: 0, failed: 0, exhausted: 0, skipped: 0 };
  const rows = await prisma.settlement.findMany({
    where: {
      category: { not: CCART_CATEGORY },
      razorpayTransferId: null,
      razorpayPaymentId: { not: null },
      orderNumber: { not: null },
      transferStatus: { in: ["PENDING_TRANSFER", "FAILED"] },
      netPayable: { gt: 0 },
    } as any,
    include: { seller: { include: { onboarding: true } } },
    orderBy: { createdAt: "asc" },
    take: 50,
  } as any);

  for (const s of rows as any[]) {
    const lb = (s.ledgerBreakdown || {}) as any;
    const prev: PayoutState | undefined = lb.payout;
    if (prev?.exhausted) { summary.skipped++; continue; }
    if (prev?.nextAttemptAt && new Date(prev.nextAttemptAt) > now) { summary.skipped++; continue; }

    // Never pay out for cancelled / returned orders.
    const order = s.orderId ? await prisma.order.findUnique({ where: { id: s.orderId }, select: { status: true } } as any) : null;
    const st = String((order as any)?.status || "").toUpperCase();
    if (/CANCEL|RETURN|RTO|REFUND/.test(st)) { summary.skipped++; continue; }
    summary.checked++;

    const rzpAccountId = usableLinkedAccountId(s.seller?.razorpayAccountId || s.seller?.onboarding?.razorpayAccountId);
    let outcome: PayoutOutcome;
    if (!rzpAccountId) {
      outcome = { transferStatus: "FAILED", error: "Seller has no Razorpay linked account" };
    } else {
      try {
        const existing = await razorpayRouteService.findPaymentTransferByOrder(s.razorpayPaymentId, s.orderNumber);
        if (existing) {
          outcome = { transferStatus: existing.onHold ? "ON_HOLD" : "SETTLED", transferId: existing.transferId };
        } else {
          const r = await razorpayRouteService.transferPaymentWithT7Hold({
            paymentId: s.razorpayPaymentId,
            sellerAccountId: rzpAccountId,
            amountInPaise: Math.round(Number(s.netPayable) * 100),
            holdDays: Number(lb.holdDays) || 7,
            holdUntilDelivered: true,
            notes: { orderNumber: s.orderNumber, sellerId: s.sellerId, netPayable: String(s.netPayable), retry: "1" },
          });
          outcome = resolvePayoutOutcome({ attempted: true, result: r });
        }
      } catch (e: any) {
        outcome = resolvePayoutOutcome({ attempted: true, thrown: e?.message || String(e) });
      }
    }
    const { payout, ok, exhausted } = applyRetryOutcome(prev, outcome, now);
    await prisma.settlement.update({
      where: { id: s.id },
      data: {
        transferStatus: ok ? outcome.transferStatus : "FAILED",
        razorpayTransferId: outcome.transferId || null,
        ...(outcome.transferStatus === "SETTLED" ? { status: "PAID", disbursedAt: now } : {}),
        failureReason: ok ? null : outcome.error || null,
        ledgerBreakdown: { ...lb, payout },
      } as any,
    });
    if (ok) summary.paid++;
    else {
      summary.failed++;
      if (exhausted) {
        summary.exhausted++;
        console.error(`[Mall Payout][ALERT] order ${s.orderNumber}: seller payout of Rs${s.netPayable} FAILED after ${payout.attempts} attempts (${payout.lastError}). Manual action required.`);
      }
    }
  }
  return summary;
}

// ---------------------------------------------------------------------------------------------
// Admin cost report
// ---------------------------------------------------------------------------------------------

export function summarizeCostRows(rows: any[]) {
  const keys = ["sellerPayout", "shippingCostEstimate", "razorpayFee", "razorpayTax", "routeFeeEstimate", "routeFeeTaxEstimate", "customerFeePaid", "couponOutflow", "netCostToCikka", "netCostExGst"];
  const totals: Record<string, number> = {};
  for (const k of keys) totals[k] = round2(rows.reduce((s, r) => s + (Number(r.costLedger?.[k]) || 0), 0));
  return { count: rows.length, ...totals };
}

export async function getCcartCostReport(from: Date, to: Date) {
  const settlements = await prisma.settlement.findMany({
    where: { category: CCART_CATEGORY, createdAt: { gte: from, lte: to } } as any,
    orderBy: { createdAt: "desc" },
    take: 5000,
  });
  const rows = settlements.map((s: any) => ({
    settlementId: s.id,
    orderNumber: s.orderNumber,
    sellerId: s.sellerId,
    createdAt: s.createdAt,
    transferStatus: s.transferStatus,
    razorpayTransferId: s.razorpayTransferId,
    costLedger: s.ledgerBreakdown?.costLedger || null,
  }));
  return { from, to, rows, totals: summarizeCostRows(rows) };
}
