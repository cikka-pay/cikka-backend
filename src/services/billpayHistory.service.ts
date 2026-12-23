/**
 * billpayHistory.service.ts — the caller's BBPS bill payments (spec 002), read from the
 * BbpsTransaction rows written by the Setu BillPay webhook. Always scoped to one userId.
 */

import type { BbpsTransaction } from "../generated/prisma/client";
import { prisma } from "../config/prisma";

export const BILLPAY_HISTORY_LIMIT = 50;

export interface BillpayHistoryItem {
  id: string;
  setuOrderId: string | null;
  bbpsTxnId: string | null;
  refId: string | null;
  billerId: string | null;
  billerName: string | null;
  category: string | null;
  mobileNumber: string | null;
  billAmount: string | null; // "601.00"
  amountPaid: string | null; // "601.00"
  status: BbpsTransaction["status"];
  paidOn: string | null; // ISO-8601
  errorCode: string | null;
  errorMessage: string | null;
  disputeRefId: string | null;
  disputeStatus: string | null;
  createdAt: string;
  updatedAt: string;
  /** Reward decided for this payment (null until the success webhook is processed). */
  reward: { tier: string; cashback: number; ciPoints: number; showPopup: boolean } | null;
}

function money(v: BbpsTransaction["billAmount"]): string | null {
  return v == null ? null : v.toFixed(2);
}

export function toBillpayHistoryItem(tx: BbpsTransaction): BillpayHistoryItem {
  return {
    id: tx.id,
    setuOrderId: tx.setuOrderId,
    bbpsTxnId: tx.bbpsTxnId,
    refId: tx.refId,
    billerId: tx.billerId,
    billerName: tx.billerName,
    category: tx.category,
    mobileNumber: tx.mobileNumber,
    billAmount: money(tx.billAmount),
    amountPaid: money(tx.amountPaid),
    status: tx.status,
    paidOn: tx.paidOn ? tx.paidOn.toISOString() : null,
    errorCode: tx.errorCode,
    errorMessage: tx.errorMessage,
    disputeRefId: tx.disputeRefId,
    disputeStatus: tx.disputeStatus,
    createdAt: tx.createdAt.toISOString(),
    updatedAt: tx.updatedAt.toISOString(),
    reward: tx.rewardTier
      ? {
          tier: tx.rewardTier,
          cashback: Number(((tx.rewardCashbackPaise ?? 0) / 100).toFixed(2)),
          ciPoints: tx.rewardPoints ?? 0,
          // 4th+ payment / over the ≤ ₹50 limit: receipt only, no rewards popup.
          showPopup: (tx.rewardPoints ?? 0) > 0 || (tx.rewardCashbackPaise ?? 0) > 0,
        }
      : null,
  };
}

/** Last 50 bill payments of this user, newest first. */
export async function listBillpayHistory(userId: string): Promise<BillpayHistoryItem[]> {
  const rows = await prisma.bbpsTransaction.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
    take: BILLPAY_HISTORY_LIMIT,
  });
  // One payment must show once: collapse rows that carry the same Bharat Connect transaction id
  // (keep the one that already has a reward decision, otherwise the newest).
  const byTxn = new Map<string, BbpsTransaction>();
  const unique: BbpsTransaction[] = [];
  for (const r of rows) {
    if (!r.bbpsTxnId) { unique.push(r); continue; }
    const k = `${r.bbpsTxnId}:${r.status}`;
    const prev = byTxn.get(k);
    if (!prev) { byTxn.set(k, r); unique.push(r); continue; }
    if (!prev.rewardTier && r.rewardTier) { unique[unique.indexOf(prev)] = r; byTxn.set(k, r); }
  }
  return unique.map(toBillpayHistoryItem);
}

/** One bill payment, only if it belongs to this user; otherwise null (→ 404). */
export async function getBillpayHistoryItem(userId: string, id: string): Promise<BillpayHistoryItem | null> {
  const row = await prisma.bbpsTransaction.findFirst({ where: { id, userId } });
  return row ? toBillpayHistoryItem(row) : null;
}

/**
 * Latest payment the webhook recorded for one Setu link session, scoped to the caller.
 * Used by the app to leave Setu's "Waiting for payment" page the moment the webhook lands.
 * Filters by userId first so the (userId, createdAt) index is used — no sessionId index needed.
 */
export async function getBillpayBySession(userId: string, sessionId: string): Promise<BillpayHistoryItem | null> {
  const tx = await prisma.bbpsTransaction.findFirst({
    where: { userId, sessionId },
    orderBy: { updatedAt: "desc" },
  });
  return tx ? toBillpayHistoryItem(tx) : null;
}
