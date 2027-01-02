import { onBbpsReferralOutcome } from "./referral.service";
/**
 * billpayWebhook.service.ts — Setu BillPay (pre-built screens) webhook processing. Spec 002.
 *
 * Flow per delivery:
 *   1. Insert a BbpsWebhookEvent row (dedupeKey unique). A unique violation means Setu is
 *      re-delivering: if the stored event was processed → "duplicate", nothing else happens;
 *      if it was stored but never processed (processedAt null, e.g. the earlier attempt threw)
 *      → process it again. Processing is idempotent, so this is safe.
 *   2. Apply the event (payment → BbpsTransaction upsert with forward-only status,
 *      dispute → dispute fields, fetch / unknown → log only).
 *   3. Mark the event processed. If step 2 throws, the error is recorded on the event and
 *      re-thrown so the controller answers 500 and Setu retries (up to 5 times).
 *
 * Keying of BbpsTransaction rows:
 *   - `orderId` (Setu order) is the primary key → `setuOrderId` (unique).
 *   - Without `orderId`, fall back on `refId` (most recent row with that refId).
 *   - With `orderId` but no row for it yet, a row that has the same `refId` and no
 *     `setuOrderId` is adopted (an earlier orderId-less event for the same payment).
 *   `refId` is deliberately NOT unique: one fetched bill (one refId) can be paid in more
 *   than one attempt (a failed UPI collection, then a retry), each with its own orderId.
 *
 * Status is forward-only (see `canTransition`).
 */

import crypto from "crypto";
import { Prisma, BbpsTxnStatus } from "../generated/prisma/client";
import type { BbpsTransaction } from "../generated/prisma/client";
import { prisma } from "../config/prisma";
import { creditBbpsSlabRewards, reverseBbpsSlabRewards } from "./billpayRewards.service";
import { applyCardPaymentToCache } from "./cardBillCache.service";
import { resolveBbpsRewardHold } from "./rewardHold.service";

// ── Config (read lazily from env; wired into src/config/env.ts separately) ────────────

export function getBillpayWebhookApiKey(): string | undefined {
  const key = process.env.SETU_BILLPAY_WEBHOOK_API_KEY?.trim();
  return key ? key : undefined;
}

export function getBbpsRewardsConfig(): { enabled: boolean; pointsPer100: number } {
  const enabled = (process.env.BBPS_REWARDS_ENABLED || "").trim().toLowerCase() === "true";
  const raw = Number(process.env.BBPS_REWARD_POINTS_PER_100 ?? 0);
  const pointsPer100 = Number.isFinite(raw) && raw > 0 ? raw : 0;
  return { enabled, pointsPer100 };
}

/**
 * Constant-time check of the `X-BILL-WEBHOOK-API-KEY` header. Both sides are hashed first so
 * timingSafeEqual gets equal-length buffers and the key length isn't leaked.
 * No key configured → always false (no open bypass in any environment).
 */
export function verifyBillpayWebhookApiKey(provided: unknown): boolean {
  const expected = getBillpayWebhookApiKey();
  if (!expected) return false;
  if (typeof provided !== "string" || provided.length === 0) return false;
  const a = crypto.createHash("sha256").update(provided, "utf8").digest();
  const b = crypto.createHash("sha256").update(expected, "utf8").digest();
  return crypto.timingSafeEqual(a, b);
}

// ── Event table ───────────────────────────────────────────────────────────────────────

export const FETCH_EVENTS = new Set(["bill_fetch_success", "bill_fetch_failure"]);

export const PAYMENT_EVENT_STATUS: Record<string, BbpsTxnStatus> = {
  bill_collection_failure: BbpsTxnStatus.FAILED,
  bill_payment_success: BbpsTxnStatus.SUCCESS,
  bill_payment_failure: BbpsTxnStatus.FAILED,
  bill_payment_refunded: BbpsTxnStatus.REFUNDED,
};

export const DISPUTE_EVENTS = new Set(["dispute_raised", "dispute_status_change"]);

export type BillpayWebhookPayload = Record<string, unknown> & { event: string };

export interface BillpayWebhookResult {
  status: "acknowledged" | "duplicate";
}

// ── Parsing helpers (Setu sends every value as a string) ─────────────────────────────

function str(v: unknown): string | null {
  if (typeof v === "string") {
    const t = v.trim();
    return t ? t : null;
  }
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return null;
}

const DECIMAL_10_2_MAX = new Prisma.Decimal("99999999.99");

/** "601.00" → Decimal(601.00). Anything unparsable, negative or too large for Decimal(10,2) → null. */
export function parseAmount(v: unknown): Prisma.Decimal | null {
  const s = str(v)?.replace(/,/g, "");
  if (!s || !/^\d+(\.\d+)?$/.test(s)) return null;
  const d = new Prisma.Decimal(s).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  return d.greaterThan(DECIMAL_10_2_MAX) ? null : d;
}

/**
 * Bill total. Setu's docs make `billDetails[]` the primary source and deprecate the top-level
 * `billAmount` (it will be removed), so use the array first: summed, because LIST billers send one
 * entry per bill. If any entry has no usable amount the sum would be wrong → top-level field.
 */
export function parseBillAmount(p: Record<string, unknown>): Prisma.Decimal | null {
  if (Array.isArray(p.billDetails) && p.billDetails.length > 0) {
    const amounts = p.billDetails.map((b) => parseAmount((b as Record<string, unknown> | null)?.billAmount));
    if (amounts.every((a): a is Prisma.Decimal => a !== null)) {
      const total = amounts.reduce((sum, a) => sum.plus(a), new Prisma.Decimal(0));
      if (!total.greaterThan(DECIMAL_10_2_MAX)) return total;
    }
  }
  return parseAmount(p.billAmount);
}

const IST_OFFSET_MS = 330 * 60 * 1000;

/** "05-11-2026 14:03:27" (DD-MM-YYYY HH:mm[:ss], IST) → Date. Unparsable → null. */
export function parsePaidOn(v: unknown): Date | null {
  const s = str(v);
  if (!s) return null;
  const m = /^(\d{2})-(\d{2})-(\d{4})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  if (!m) return null;
  const [day, month, year, hour, minute, second] = [m[1], m[2], m[3], m[4], m[5], m[6] ?? "0"].map(Number);
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return null;
  const asUtc = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  // Reject overflowing dates such as 31-02-2026
  if (asUtc.getUTCFullYear() !== year || asUtc.getUTCMonth() !== month - 1 || asUtc.getUTCDate() !== day) {
    return null;
  }
  return new Date(asUtc.getTime() - IST_OFFSET_MS);
}

/** `error` may arrive as a plain string, a JSON string or an object. */
export function parseSetuError(v: unknown): { code: string | null; message: string | null } {
  if (v == null || v === "") return { code: null, message: null };
  let value: unknown = v;
  if (typeof v === "string" && v.trim().startsWith("{")) {
    try {
      value = JSON.parse(v);
    } catch {
      value = v;
    }
  }
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return {
      code: str(o.code) ?? str(o.errorCode),
      message: str(o.message) ?? str(o.reason) ?? str(o.errorMessage) ?? str(o.description),
    };
  }
  return { code: null, message: str(value) };
}

export function buildDedupeKey(payload: Record<string, unknown>): string {
  const event = str(payload.event) ?? "unknown";
  const id =
    str(payload.txnId) ??
    str(payload.orderId) ??
    str(payload.referenceId) ??
    str(payload.refId) ??
    str(payload.sessionId);
  // A dispute moves through several statuses with the same ids, so each status change is
  // its own event; everything else is one delivery per event per id.
  const status = event === "dispute_status_change" ? str(payload.status) : null;
  if (id) return status ? `${event}:${id}:${status}` : `${event}:${id}`;
  // No identifier at all — fall back on the payload content so exact re-deliveries still dedupe.
  const hash = crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  return `${event}:sha256:${hash}`;
}

function isUniqueViolation(err: unknown): boolean {
  return !!err && typeof err === "object" && (err as { code?: unknown }).code === "P2002";
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ── Status rules ──────────────────────────────────────────────────────────────────────

/**
 * Forward-only status machine:
 *   PENDING  → SUCCESS | FAILED | REFUNDED
 *   FAILED   → REFUNDED, or → SUCCESS only on `bill_payment_success` (Setu's word that the
 *              biller was paid is authoritative; a collection/payment failure for the same
 *              order can be delivered before or out of order with it)
 *   SUCCESS  → REFUNDED (never downgraded to FAILED by a late failure event)
 *   REFUNDED → nothing (final)
 */
export function canTransition(from: BbpsTxnStatus, to: BbpsTxnStatus, event: string): boolean {
  if (from === to) return false;
  switch (from) {
    case BbpsTxnStatus.PENDING:
      return true;
    case BbpsTxnStatus.FAILED:
      return to === BbpsTxnStatus.REFUNDED || (to === BbpsTxnStatus.SUCCESS && event === "bill_payment_success");
    case BbpsTxnStatus.SUCCESS:
      return to === BbpsTxnStatus.REFUNDED;
    default:
      return false;
  }
}

// ── Entry point ───────────────────────────────────────────────────────────────────────

export async function handleBillpayWebhook(payload: BillpayWebhookPayload): Promise<BillpayWebhookResult> {
  const event = payload.event;
  const dedupeKey = buildDedupeKey(payload);
  const jsonPayload = payload as unknown as Prisma.InputJsonValue;

  let eventId: string;
  try {
    const row = await prisma.bbpsWebhookEvent.create({
      data: { event, dedupeKey, payload: jsonPayload },
    });
    eventId = row.id;
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    const existing = await prisma.bbpsWebhookEvent.findUnique({ where: { dedupeKey } });
    if (!existing) throw err;
    if (existing.processedAt) return { status: "duplicate" };
    // Stored by an earlier delivery that failed to process — process it again.
    eventId = existing.id;
  }

  try {
    await applyEvent(event, payload);
    await prisma.bbpsWebhookEvent.update({
      where: { id: eventId },
      data: { processedAt: new Date(), error: null },
    });
  } catch (err) {
    await prisma.bbpsWebhookEvent
      .update({ where: { id: eventId }, data: { error: errorText(err).slice(0, 2000) } })
      .catch(() => undefined);
    throw err;
  }

  return { status: "acknowledged" };
}

async function applyEvent(event: string, p: Record<string, unknown>): Promise<void> {
  if (FETCH_EVENTS.has(event)) return; // analytics only: the event row is the record
  const target = PAYMENT_EVENT_STATUS[event];
  if (target) return applyPaymentEvent(event, target, p);
  if (DISPUTE_EVENTS.has(event)) return applyDisputeEvent(event, p);
  console.warn(`[BillPay webhook] Unknown event "${event}" stored without processing`);
}

// ── Payment events ────────────────────────────────────────────────────────────────────

async function resolveUserId(customerId: unknown): Promise<string | null> {
  const id = str(customerId);
  if (!id) return null;
  const user = await prisma.user.findUnique({ where: { id }, select: { id: true } });
  return user?.id ?? null;
}

async function findTransaction(orderId: string | null, refId: string | null, txnId: string | null = null): Promise<BbpsTransaction | null> {
  if (orderId) {
    const byOrder = await prisma.bbpsTransaction.findUnique({ where: { setuOrderId: orderId } });
    if (byOrder) return byOrder;
  }
  // Same Bharat Connect transaction id = same payment, even when Setu sends it under a different orderId
  // (otherwise one payment shows twice in history and is counted twice by the reward rules).
  if (txnId) {
    const byTxn = await prisma.bbpsTransaction.findFirst({ where: { bbpsTxnId: txnId }, orderBy: { createdAt: "asc" } });
    if (byTxn) return byTxn;
  }
  if (refId) {
    return prisma.bbpsTransaction.findFirst({
      where: orderId ? { refId, setuOrderId: null } : { refId },
      orderBy: { createdAt: "desc" },
    });
  }
  return null;
}

type TxnFields = Pick<
  Prisma.BbpsTransactionUncheckedUpdateInput,
  | "bbpsTxnId"
  | "refId"
  | "sessionId"
  | "mobileNumber"
  | "billerId"
  | "billerName"
  | "category"
  | "billAmount"
  | "amountPaid"
  | "paidOn"
>;

function extractFields(p: Record<string, unknown>): Record<keyof TxnFields, unknown> {
  return {
    bbpsTxnId: str(p.txnId),
    refId: str(p.refId),
    sessionId: str(p.sessionId),
    mobileNumber: str(p.mobileNumber),
    billerId: str(p.billerId),
    billerName: str(p.billerName),
    category: str(p.billerCategory),
    billAmount: parseBillAmount(p),
    amountPaid: parseAmount(p.amountPaid),
    paidOn: parsePaidOn(p.paidOn),
  };
}

const MAX_WRITE_ATTEMPTS = 3;

async function emitBbpsStatusNotification(params: {
  userId: string;
  target: BbpsTxnStatus;
  billerName: string;
  amount: number;
  bbpsTxnId: string;
  errorMessage?: string | null;
  rewards?: { cashbackEarned: number; ciPointsEarned: number } | null;
}) {
  const { userId, target, billerName, amount, bbpsTxnId, errorMessage, rewards } = params;
  if (!userId) return;
  const { createUserNotificationSafely } = await import("../utils/userNotifications");

  if (target === BbpsTxnStatus.FAILED) {
    await createUserNotificationSafely({
      userId,
      category: "bills",
      templateKey: "BILL_FAILED",
      vars: {
        biller: billerName,
        failureReason:
          errorMessage || `Payment of ₹${amount.toLocaleString("en-IN")} could not be completed. Tap to inspect.`,
      },
      title: `${billerName} Payment Failed`,
      body:
        errorMessage ||
        `Payment of ₹${amount.toLocaleString("en-IN")} could not be completed. Tap to inspect.`,
      screen: "payment-history",
      params: { highlightTxId: bbpsTxnId, initialFilter: "failed" },
      actionLabel: "View Failed Bill",
      metadata: {
        type: "BILL_FAILED",
        bbpsTxnId,
        billerName,
        amount,
        status: "FAILED",
      },
    });
    return;
  }

  if (target === BbpsTxnStatus.SUCCESS) {
    // Notification engine (P0 push + in-app, deduped per txn) + P2 Pay->Mall bridge +10 min.
    const { notifyBillPaid } = await import("./notificationTriggers.service");
    await notifyBillPaid({
      userId,
      txnId: bbpsTxnId,
      amount,
      biller: billerName,
      cashback: rewards?.cashbackEarned,
      points: rewards?.ciPointsEarned,
    });

    // Mark matching unread BILL_DUE reminders for this biller as read
    const token = billerName.toLowerCase().split(/\s+/)[0];
    if (token && token.length >= 3 && prisma.userNotification) {
      await prisma.userNotification
        .updateMany({
          where: {
            userId,
            category: "bills",
            read: false,
            title: { contains: token, mode: "insensitive" },
          },
          data: { read: true },
        })
        .catch(() => { });
    }
    return;
  }

  if (target === BbpsTxnStatus.REFUNDED) {
    await createUserNotificationSafely({
      userId,
      category: "bills",
      templateKey: "BILL_REFUNDED",
      vars: { biller: billerName, amount: amount.toLocaleString("en-IN") },
      title: `Bill Refunded: ${billerName}`,
      body: `₹${amount.toLocaleString("en-IN")} for ${billerName} has been refunded.`,
      screen: "payment-history",
      params: { highlightTxId: bbpsTxnId, initialFilter: "utilities" },
      actionLabel: "View Receipt",
      metadata: {
        type: "BILL_REFUNDED",
        bbpsTxnId,
        billerName,
        amount,
        status: "REFUNDED",
      },
    });
  }
}

async function applyPaymentEvent(event: string, target: BbpsTxnStatus, p: Record<string, unknown>): Promise<void> {
  const orderId = str(p.orderId);
  const refId = str(p.refId);
  if (!orderId && !refId) {
    console.warn(`[BillPay webhook] ${event} has neither orderId nor refId — no transaction row written`);
    return;
  }

  const fields = extractFields(p);
  const userId = await resolveUserId(p.customerId);
  const err = parseSetuError(p.error);
  const errorData =
    target === BbpsTxnStatus.SUCCESS
      ? { errorCode: null, errorMessage: null }
      : { errorCode: err.code, errorMessage: err.message };
  const rawPayload = p as Prisma.InputJsonValue;

  for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
    const existing = await findTransaction(orderId, refId, str(p.txnId));

    if (!existing) {
      try {
        const created = await prisma.bbpsTransaction.create({
          data: {
            ...(fields as Prisma.BbpsTransactionUncheckedCreateInput),
            setuOrderId: orderId,
            userId,
            status: target,
            ...errorData,
            rawPayload,
          },
        });
        const createdRewards = await applyRewards(event, created);
        if (userId) {
          await emitBbpsStatusNotification({
            userId,
            target,
            billerName: created.billerName || "Bill",
            amount: Number(created.amountPaid ?? created.billAmount ?? 0),
            bbpsTxnId: created.bbpsTxnId || created.refId || created.setuOrderId || created.id,
            errorMessage: err.message,
            rewards: createdRewards,
          });
        }
        return;
      } catch (e) {
        if (isUniqueViolation(e)) continue; // a concurrent delivery created it — re-read
        throw e;
      }
    }

    const transition = canTransition(existing.status, target, event);
    const data: Prisma.BbpsTransactionUncheckedUpdateManyInput = {};
    // Identity/detail fields: a status-changing event overwrites with what it carries;
    // any other (late / stale) event only fills gaps.
    for (const [key, value] of Object.entries(fields) as [keyof TxnFields, unknown][]) {
      if (value == null) continue;
      if (transition || existing[key] == null) (data as Record<string, unknown>)[key] = value;
    }
    if (orderId && !existing.setuOrderId) data.setuOrderId = orderId;
    if (userId && !existing.userId) data.userId = userId;
    if (transition) {
      Object.assign(data, { status: target, ...errorData, rawPayload });
    } else {
      console.info(
        `[BillPay webhook] ${event} ignored for status: ${existing.status} → ${target} not allowed (txn ${existing.id})`
      );
    }

    if (Object.keys(data).length > 0) {
      // Optimistic guard: only write if nobody changed the status since we read it.
      const res = await prisma.bbpsTransaction.updateMany({
        where: { id: existing.id, status: existing.status },
        data,
      });
      if (res.count === 0) continue;
    }

    const updatedRewards = await applyRewards(event, { ...existing, ...(data as Partial<BbpsTransaction>) });
    if (
      transition &&
      (target === BbpsTxnStatus.FAILED ||
        target === BbpsTxnStatus.SUCCESS ||
        target === BbpsTxnStatus.REFUNDED) &&
      (userId || existing.userId)
    ) {
      const targetUserId = (userId || existing.userId) as string;
      const amtNum = Number(fields.amountPaid ?? fields.billAmount ?? existing.amountPaid ?? existing.billAmount ?? 0);
      const billerNameStr = (typeof fields.billerName === "string" && fields.billerName) || existing.billerName || "Bill";
      const bbpsTxnIdStr = (typeof fields.bbpsTxnId === "string" && fields.bbpsTxnId) || existing.bbpsTxnId || existing.refId || existing.id;
      await emitBbpsStatusNotification({
        userId: targetUserId,
        target,
        billerName: billerNameStr,
        amount: amtNum,
        bbpsTxnId: bbpsTxnIdStr,
        errorMessage: err.message,
        rewards: updatedRewards,
      });
    }
    return;
  }

  throw new Error(`BbpsTransaction write conflict for ${orderId ?? refId} after ${MAX_WRITE_ATTEMPTS} attempts`);
}

// ── CI Points hook ────────────────────────────────────────────────────────────────────

/**
 * Runs on every (re)processing of a success/refund event, based on the row's resulting
 * status rather than on "did the status just change", so a retry after a failed wallet
 * write still credits. Wallet idempotency keys make repeats no-ops.
 *   - bill_payment_success & row SUCCESS → credit (only when BBPS_REWARDS_ENABLED=true)
 *   - bill_payment_refunded & row REFUNDED → reverse exactly what EARN_BBPS:<orderId>
 *     credited, if anything (independent of the flag, so turning the flag off later
 *     doesn't leave earned points on a refunded bill).
 */
async function applyRewards(
  event: string,
  txn: Pick<
    BbpsTransaction,
    "id" | "status" | "userId" | "setuOrderId" | "bbpsTxnId" | "refId" | "amountPaid" | "billAmount" | "billerName" | "category"
  > & { sessionId?: string | null; billerId?: string | null; paidOn?: Date | null; rawPayload?: unknown }
): Promise<{ cashbackEarned: number; ciPointsEarned: number } | null> {
  if (!txn.userId && event === "bill_payment_success" && txn.status === BbpsTxnStatus.SUCCESS) {
    // User not resolvable yet: remember the reward so the sweep applies it once userId is backfilled.
    console.warn(`[BillPay webhook][ALERT] SUCCESS for txn ${txn.id} without a resolvable user; reward queued`);
    await prisma.pendingBbpsReward
      .upsert({ where: { bbpsTxnId: txn.id }, update: {}, create: { bbpsTxnId: txn.id } })
      .catch((e: any) => console.error(`[BillPay webhook][ALERT] could not queue pending reward ${txn.id}: ${e?.message}`));
    return null;
  }
  if (!txn.userId || (!txn.setuOrderId && !txn.bbpsTxnId)) return null;

  // Referral: SUCCESS creates (if needed) + releases the referrer's held reward; FAILED/REFUNDED reverse it.
  try {
    await onBbpsReferralOutcome(txn);
  } catch (e: any) {
    console.error(`[Referral] BBPS outcome hook failed for txn ${txn.id}: ${e?.message || e}`);
  }

  if (event === "bill_payment_success" && txn.status === BbpsTxnStatus.SUCCESS) {
    // Minus logic: reduce the cached card bill, reset the fetch ladder, bump the streak (idempotent per txn, never blocks rewards).
    try {
      await applyCardPaymentToCache({
        userId: txn.userId,
        txnId: txn.id,
        billerId: txn.billerId,
        category: txn.category,
        amountPaid: Number(txn.amountPaid ?? txn.billAmount ?? 0),
        rawPayload: txn.rawPayload,
        paidAt: txn.paidOn ?? null,
      });
    } catch (e: any) {
      console.error(`[BillPay webhook] card cache update failed for txn ${txn.id}: ${e?.message || e}`);
    }
    // Credit + hold release in ONE transaction (no double-count, no dip); hold released only after all parts credited.
    const summary = await creditBbpsSlabRewards(txn, {
      releaseHold: (tx) => resolveBbpsRewardHold(txn.userId, txn.sessionId, txn.status, txn.setuOrderId, tx, txn.refId),
    });
    return null;
  }

  if (event === "bill_payment_refunded" && txn.status === BbpsTxnStatus.REFUNDED) {
    await reverseBbpsSlabRewards(txn);
  }
  // Failed / refunded: only the unconfirmed hold goes away; older balance is untouched.
  await resolveBbpsRewardHold(txn.userId, txn.sessionId, txn.status, txn.setuOrderId, undefined, txn.refId);
  return null;
}

// ── Dispute events ────────────────────────────────────────────────────────────────────

async function applyDisputeEvent(event: string, p: Record<string, unknown>): Promise<void> {
  const txnId = str(p.txnId);
  if (!txnId) {
    console.warn(`[BillPay webhook] ${event} without txnId — stored only`);
    return;
  }
  const txn = await prisma.bbpsTransaction.findFirst({
    where: { bbpsTxnId: txnId },
    orderBy: { createdAt: "desc" },
  });
  if (!txn) {
    console.warn(`[BillPay webhook] ${event} for unknown txnId ${txnId} — stored only`);
    return;
  }

  const referenceId = str(p.referenceId);
  const status = str(p.status) ?? (event === "dispute_raised" ? "RAISED" : null);
  const data: Prisma.BbpsTransactionUncheckedUpdateInput = {};
  if (referenceId) data.disputeRefId = referenceId;
  // A late `dispute_raised` must not overwrite a status set by `dispute_status_change`.
  if (status && (event === "dispute_status_change" || !txn.disputeStatus)) data.disputeStatus = status;
  if (Object.keys(data).length === 0) return;

  await prisma.bbpsTransaction.update({ where: { id: txn.id }, data });
}

/** Apply rewards queued for SUCCESS payments whose user could not be resolved at webhook time. */
export async function sweepPendingBbpsRewards(): Promise<number> {
  const pending = await prisma.pendingBbpsReward.findMany({ where: { appliedAt: null }, take: 100 });
  let applied = 0;
  for (const p of pending) {
    try {
      const txn = await prisma.bbpsTransaction.findUnique({ where: { id: p.bbpsTxnId } });
      if (!txn) continue;
      let userId = txn.userId;
      if (!userId) {
        const cid = str((txn.rawPayload as any)?.customerId);
        userId = (await resolveUserId(cid)) ?? null;
        if (userId) await prisma.bbpsTransaction.updateMany({ where: { id: txn.id, userId: null }, data: { userId } });
      }
      if (!userId) continue;
      if (txn.status === BbpsTxnStatus.SUCCESS) {
        await applyRewards("bill_payment_success", { ...txn, userId });
      }
      await prisma.pendingBbpsReward.update({ where: { id: p.id }, data: { appliedAt: new Date() } });
      applied++;
    } catch (e: any) {
      console.error(`[BillPay webhook][ALERT] pending reward ${p.bbpsTxnId} failed: ${e?.message}`);
    }
  }
  return applied;
}
