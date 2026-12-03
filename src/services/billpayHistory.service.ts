/**
 * billpayHistory.service.ts — the caller's BBPS bill payments (spec 002), read from the
 * BbpsTransaction rows written by the Setu BillPay webhook. Always scoped to one userId.
 */

import type { BbpsTransaction } from "../generated/prisma/client";
import { prisma } from "../config/prisma";
import { creditBbpsSlabRewards, type BbpsRewardSummary } from "./billpayRewards.service";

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
  rewards?: BbpsRewardSummary;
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
  };
}

/** Last 50 bill payments of this user, newest first. */
export async function listBillpayHistory(userId: string): Promise<BillpayHistoryItem[]> {
  const rows = await prisma.bbpsTransaction.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
    take: BILLPAY_HISTORY_LIMIT,
  });
  return rows.map(toBillpayHistoryItem);
}

/** One bill payment, only if it belongs to this user; otherwise null (→ 404). */
export async function getBillpayHistoryItem(userId: string, id: string): Promise<BillpayHistoryItem | null> {
  const row = await prisma.bbpsTransaction.findFirst({ where: { id, userId } });
  return row ? toBillpayHistoryItem(row) : null;
}

export interface RecordBillpayReceiptInput {
  bbpsTxnId?: string | null;
  billerId?: string | null;
  billerName?: string | null;
  category?: string | null;
  amountPaid: number;
  billAmount?: number | null;
  status?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  paidOn?: string | null;
  customerName?: string | null;
  paidVia?: string | null;
  mobileNumber?: string | null;
}

const normalizeBillpayStatus = (raw?: string | null): "SUCCESS" | "FAILED" | "PENDING" | "REFUNDED" => {
  const s = (raw || "").toUpperCase().trim();
  if (s === "FAILED" || s === "FAILURE" || s === "DECLINED" || s === "CANCELLED" || s === "ERROR") {
    return "FAILED";
  }
  if (s === "PENDING" || s === "INITIATED" || s === "PROCESSING" || s === "IN_PROGRESS") {
    return "PENDING";
  }
  if (s === "REFUNDED" || s === "REVERSED") {
    return "REFUNDED";
  }
  return "SUCCESS";
};

/**
 * Records a verified Setu BillPay transaction/receipt captured from the live payment screen
 * or Setu's Transactions page. Deduplicates by `(userId, bbpsTxnId)` so webhooks never duplicate rows.
 */
export async function recordBillpayReceipt(
  userId: string,
  input: RecordBillpayReceiptInput
): Promise<BillpayHistoryItem> {
  const cleanTxnId = input.bbpsTxnId?.trim() || null;
  const normalizedStatus = normalizeBillpayStatus(input.status);
  const paidDate = input.paidOn ? new Date(input.paidOn) : new Date();
  const validPaidOn = Number.isNaN(paidDate.getTime()) ? new Date() : paidDate;
  const amountVal = Number.isFinite(input.amountPaid) && input.amountPaid > 0 ? input.amountPaid : 0;
  const billVal =
    input.billAmount != null && Number.isFinite(input.billAmount) && input.billAmount > 0
      ? input.billAmount
      : amountVal;

  const rawPayload = {
    source: "setu_webview_sync",
    customerName: input.customerName || null,
    paidVia: input.paidVia || "UPI",
    completedAt: input.paidOn || validPaidOn.toISOString(),
  };

  if (cleanTxnId) {
    const existing = await prisma.bbpsTransaction.findFirst({
      where: { userId, bbpsTxnId: cleanTxnId },
    });
    if (existing) {
      const nextStatus =
        existing.status === "SUCCESS" && normalizedStatus === "PENDING"
          ? "SUCCESS"
          : normalizedStatus;
      const updated = await prisma.bbpsTransaction.update({
        where: { id: existing.id },
        data: {
          status: nextStatus,
          errorCode: input.errorCode ?? existing.errorCode ?? null,
          errorMessage: input.errorMessage ?? existing.errorMessage ?? null,
          billerId: existing.billerId || input.billerId || null,
          billerName: input.billerName || existing.billerName || null,
          category: input.category || existing.category || null,
          amountPaid: amountVal > 0 ? amountVal : existing.amountPaid,
          billAmount: existing.billAmount ?? billVal,
          paidOn: existing.paidOn ?? validPaidOn,
          mobileNumber: existing.mobileNumber || input.mobileNumber || null,
          rawPayload: {
            ...(typeof existing.rawPayload === "object" && existing.rawPayload ? existing.rawPayload : {}),
            ...rawPayload,
          },
        },
      });
      const rewards = await creditBbpsSlabRewards(updated);
      return { ...toBillpayHistoryItem(updated), rewards };
    }
  } else if (input.billerName && amountVal > 0) {
    const dayStart = new Date(validPaidOn);
    dayStart.setHours(0, 0, 0, 0);
    const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);
    const existingSameDay = await prisma.bbpsTransaction.findFirst({
      where: {
        userId,
        billerName: input.billerName,
        amountPaid: amountVal,
        status: normalizedStatus,
        paidOn: { gte: dayStart, lt: dayEnd },
      },
    });
    if (existingSameDay) {
      const rewards = await creditBbpsSlabRewards(existingSameDay);
      return { ...toBillpayHistoryItem(existingSameDay), rewards };
    }
  }

  const created = await prisma.bbpsTransaction.create({
    data: {
      userId,
      bbpsTxnId: cleanTxnId,
      billerId: input.billerId || null,
      billerName: input.billerName || null,
      category: input.category || "Bill Payment",
      mobileNumber: input.mobileNumber || null,
      billAmount: billVal,
      amountPaid: amountVal,
      status: normalizedStatus,
      errorCode: input.errorCode || null,
      errorMessage: input.errorMessage || null,
      paidOn: validPaidOn,
      rawPayload,
    },
  });
  const rewards = await creditBbpsSlabRewards(created);
  return { ...toBillpayHistoryItem(created), rewards };
}
