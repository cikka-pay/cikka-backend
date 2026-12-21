/**
 * Cikka Mall "Apply Cashback Discount".
 *
 * Cashback earned lands in the Rewards Wallet; the buyer withdraws it to the Main Account
 * (wallet.cashPaise -> main.cashPaise) and ONLY main cash can be applied here, capped at
 * ₹200 and 20% of the product subtotal, never against the platform fee. Spending main cash never
 * locks any order (the lock happens at withdrawal into Main).
 *
 * Flow:
 *  1. /mall/quote shows the discount (computeMallCashbackDiscount).
 *  2. At create-order the discount is RESERVED (main cash debited) in the same DB transaction as the
 *     reservation row; Razorpay order amount = server total. verifyPayment rejects underpayment,
 *     then CAPTURES the reservation (per-order shares). Never-captured reservations are restored
 *     (cancel/failure endpoint or expiry sweep).
 *  3. If an order is cancelled, restoreMallCashbackForOrder puts that order's share back.
 */
import { prisma } from "../config/prisma";
import { WalletTxType } from "../generated/prisma/client";
import { DEFAULT_SETTLEMENT_CONFIG } from "./settlementCalculator.service";
import { applyEntryTx, walletService } from "./wallet.service";
import { razorpayService } from "./razorpay.service";

/** Single source for the cashback cap (quote + verify both import these). */
/** At most this share of the items' value can be paid with cashback. */
export const MALL_CASHBACK_MAX_SHARE = 0.2;
/** At most this many rupees of cashback per checkout. */
export const MALL_CASHBACK_MAX_PER_ORDER = 200;

const round2 = (n: number) => Math.round(n * 100) / 100;

/** The cashback discount (₹, whole rupees) a buyer may apply on a Mall checkout. */
export function computeMallCashbackDiscount(itemsSubtotal: number, cashbackBalanceRupees: number): number {
  if (!(itemsSubtotal > 0) || !(cashbackBalanceRupees > 0)) return 0;
  return Math.max(
    0,
    Math.min(
      Math.round(itemsSubtotal * MALL_CASHBACK_MAX_SHARE),
      Math.floor(cashbackBalanceRupees),
      MALL_CASHBACK_MAX_PER_ORDER
    )
  );
}

/** Items subtotal priced from the database (variant price when variantId is set), like /mall/quote. */
export async function priceMallItems(items: any[]): Promise<number> {
  let subtotal = 0;
  for (const item of Array.isArray(items) ? items : []) {
    const qty = Math.max(1, Math.round(Number(item?.qty ?? item?.quantity) || 1));
    const productId = item?.productId || item?.product_id || item?.id;
    const variantId = item?.variantId || item?.variant_id;
    const product = productId
      ? await prisma.product
          .findUnique({ where: { id: String(productId) }, select: { price: true, variants: { select: { id: true, price: true } } } })
          .catch(() => null)
      : null;
    const variant = product && variantId ? product.variants.find((v) => v.id === String(variantId)) : null;
    const unit = product ? Number(variant?.price ?? product.price) : Number(item?.unit_price ?? item?.price ?? 0);
    subtotal += (Number.isFinite(unit) ? unit : 0) * qty;
  }
  return round2(subtotal);
}

export const mallPlatformFeeTotal = () =>
  round2(DEFAULT_SETTLEMENT_CONFIG.customerPlatformFee * (1 + DEFAULT_SETTLEMENT_CONFIG.gstRate / 100));

/** Pure: server total (paise) = items + platform fee - cashback discount actually reserved. */
export function computeMallTotalPaise(subtotalRupees: number, feeRupees: number, discountPaise: number): number {
  return Math.max(0, Math.round((subtotalRupees + feeRupees) * 100) - Math.max(0, discountPaise));
}

const cashbackKeyForOrder = (orderNumber: string) => `MALL_CASHBACK:${orderNumber}`;
const reserveKey = (id: string) => `MALL_CASHBACK_RESERVE:${id}`;
const restoreKey = (id: string) => `MALL_CASHBACK_RESTORE:${id}`;

/**
 * Reserve (debit) main cashback and create the payment-intent record in ONE DB transaction.
 * The discount is min(rule cap, live main balance) computed here, never from the client.
 */
export async function reserveMallCashback(params: {
  userId: string;
  items: any[];
  wantCashback: boolean;
}): Promise<{ reservationId: string | null; discountPaise: number; totalPaise: number; subtotal: number; fee: number }> {
  const subtotal = await priceMallItems(params.items);
  const fee = mallPlatformFeeTotal();
  let discountPaise = 0;
  if (params.wantCashback) {
    const bal = await walletService.getBalance(params.userId);
    discountPaise = computeMallCashbackDiscount(subtotal, bal.mainCashRupees) * 100;
  }
  const totalPaise = computeMallTotalPaise(subtotal, fee, discountPaise);
  if (discountPaise <= 0) return { reservationId: null, discountPaise: 0, totalPaise, subtotal, fee };

  const reservation = await prisma.$transaction(async (tx) => {
    const r = await tx.mallCashbackReservation.create({
      data: { userId: params.userId, cashPaise: discountPaise, quotedTotalPaise: totalPaise },
    });
    await applyEntryTx(tx, {
      userId: params.userId,
      txType: WalletTxType.CASHBACK_REDEEM,
      cashPaiseDelta: -discountPaise,
      pool: "MAIN",
      idempotencyKey: reserveKey(r.id),
      description: "Cashback reserved for Cikka Mall checkout",
    });
    return r;
  });
  return { reservationId: reservation.id, discountPaise, totalPaise, subtotal, fee };
}

export async function attachReservationToRazorpayOrder(reservationId: string, razorpayOrderId: string) {
  await prisma.mallCashbackReservation.update({ where: { id: reservationId }, data: { razorpayOrderId } });
}

/** Put a never-captured reservation back into Main (idempotent). Returns paise restored. */
export async function restoreMallCashbackReservation(reservationId: string): Promise<number> {
  return prisma.$transaction(async (tx) => {
    const r = await tx.mallCashbackReservation.findUnique({ where: { id: reservationId } });
    if (!r || r.status !== "RESERVED") return 0;
    await applyEntryTx(tx, {
      userId: r.userId,
      txType: WalletTxType.EARN_CASHBACK,
      cashPaiseDelta: r.cashPaise,
      pool: "MAIN",
      idempotencyKey: restoreKey(r.id),
      description: "Cashback restored: Cikka Mall payment not completed",
    });
    await tx.mallCashbackReservation.update({ where: { id: r.id }, data: { status: "RESTORED" } });
    return r.cashPaise;
  });
}

export async function restoreMallCashbackForRazorpayOrder(razorpayOrderId: string, userId?: string | null) {
  const r = await prisma.mallCashbackReservation.findUnique({ where: { razorpayOrderId } });
  if (!r || (userId && r.userId !== userId)) return 0;
  return restoreMallCashbackReservation(r.id);
}

/** Restore RESERVED reservations older than maxAgeMinutes whose payment never completed. */
export async function sweepExpiredMallCashbackReservations(maxAgeMinutes = 120): Promise<number> {
  const cutoff = new Date(Date.now() - maxAgeMinutes * 60_000);
  const stale = await prisma.mallCashbackReservation.findMany({
    where: { status: "RESERVED", createdAt: { lt: cutoff } },
    select: { id: true, razorpayOrderId: true },
    take: 100,
  });
  let n = 0;
  for (const r of stale) {
    try {
      if (r.razorpayOrderId) {
        const paymentStatus = await razorpayService.getOrderPaymentStatus(r.razorpayOrderId).catch(() => null);
        if (paymentStatus?.status === "paid") {
          console.warn(
            `[MallCashback][ALERT] skipping expiry restore for reservation=${r.id}: Razorpay order ${r.razorpayOrderId} is PAID`
          );
          continue;
        }
      }
      if (await restoreMallCashbackReservation(r.id)) n++;
    } catch (e: any) {
      console.error(`[MallCashback][ALERT] expiry restore failed reservation=${r.id}: ${e?.message}`);
    }
  }
  return n;
}

export class UnderpaidError extends Error {
  code = "UNDERPAID";
  constructor(public expectedPaise: number, public paidPaise: number) {
    super(`Paid amount ${paidPaise} is below the quoted total ${expectedPaise}`);
  }
}

/**
 * At verifyPayment: the captured amount must cover the server-quoted total for this intent.
 * With a reservation the quote is stored; without one, the items are re-priced (no discount).
 */
export async function assertPaidCoversQuote(params: {
  razorpayOrderId: string;
  userId?: string | null;
  items: any[];
  paidAmountPaise?: number;
}): Promise<{ reservationId: string | null }> {
  const { razorpayOrderId, paidAmountPaise } = params;
  const r = await prisma.mallCashbackReservation.findUnique({ where: { razorpayOrderId } });
  if (r && params.userId && r.userId !== params.userId) throw new UnderpaidError(r.quotedTotalPaise, paidAmountPaise ?? 0);
  if (paidAmountPaise === undefined) return { reservationId: r?.id ?? null };
  if (r) {
    if (r.status === "RESTORED") {
      console.error(`[MallCashback][ALERT] payment captured for RESTORED reservation ${r.id} order=${razorpayOrderId}`);
      throw new UnderpaidError(r.quotedTotalPaise + r.cashPaise, paidAmountPaise);
    }
    if (paidAmountPaise < r.quotedTotalPaise) throw new UnderpaidError(r.quotedTotalPaise, paidAmountPaise);
    return { reservationId: r.id };
  }
  const subtotal = await priceMallItems(params.items);
  if (subtotal > 0) {
    const full = computeMallTotalPaise(subtotal, mallPlatformFeeTotal(), 0);
    if (paidAmountPaise < full) throw new UnderpaidError(full, paidAmountPaise);
  }
  return { reservationId: null };
}

/** After orders exist: mark the reservation CAPTURED and record per-order shares (for restore on cancel). */
export async function captureMallCashbackReservation(
  reservationId: string | null,
  processedOrders: Array<{ order_number: string; gross_amount?: number }>
): Promise<{ cashbackUsed: number }> {
  if (!reservationId) return { cashbackUsed: 0 };
  const r = await prisma.mallCashbackReservation.findUnique({ where: { id: reservationId } });
  if (!r || r.status === "RESTORED") return { cashbackUsed: 0 };
  if (r.status === "CAPTURED") return { cashbackUsed: r.cashPaise / 100 };
  const weights = processedOrders.map((o) => Math.max(0, Number(o.gross_amount) || 0));
  const totalWeight = weights.reduce((a, b) => a + b, 0);
  let remaining = r.cashPaise;
  const shares: Array<{ orderNumber: string; paise: number }> = [];
  processedOrders.forEach((o, i) => {
    const last = i === processedOrders.length - 1;
    const share = last
      ? remaining
      : Math.floor((r.cashPaise * (totalWeight > 0 ? weights[i] / totalWeight : 1 / processedOrders.length)));
    remaining -= share;
    if (share > 0) shares.push({ orderNumber: o.order_number, paise: share });
  });
  await prisma.$transaction(async (tx) => {
    for (const sh of shares) {
      await tx.mallCashbackShare.upsert({
        where: { orderNumber: sh.orderNumber },
        update: {},
        create: { reservationId: r.id, orderNumber: sh.orderNumber, paise: sh.paise },
      });
    }
    await tx.mallCashbackReservation.update({ where: { id: r.id }, data: { status: "CAPTURED" } });
  });
  return { cashbackUsed: r.cashPaise / 100 };
}

/** Debit main cash for every order share atomically. Idempotent per order (ledger key). */
export async function debitMainCashShares(userId: string, shares: Array<{ orderNumber: string; paise: number }>) {
  await prisma.$transaction(async (tx) => {
    for (const sh of shares) {
      await applyEntryTx(tx, {
        userId,
        txType: WalletTxType.CASHBACK_REDEEM,
        cashPaiseDelta: -sh.paise,
        pool: "MAIN",
        idempotencyKey: cashbackKeyForOrder(sh.orderNumber),
        orderId: sh.orderNumber,
        description: `Cashback used on Cikka Mall order #${sh.orderNumber}`,
      });
    }
  });
}

/** Cashback (₹) that was used on this order, from the ledger. */
export async function getMallCashbackUsedForOrder(orderNumber: string): Promise<number> {
  const share = await prisma.mallCashbackShare.findUnique({ where: { orderNumber }, select: { paise: true } });
  if (share) return share.paise / 100;
  const entry = await prisma.loyaltyLedger.findUnique({
    where: { idempotencyKey: cashbackKeyForOrder(orderNumber) },
    select: { cashPaiseDelta: true },
  });
  return entry ? Math.abs(entry.cashPaiseDelta) / 100 : 0;
}

/** Put the cashback used on a cancelled order back into the buyer's Main Account (idempotent). */
export async function restoreMallCashbackForOrder(
  order: { id: string; orderNumber: string; userId: string | null },
  opts: { reversalKey?: string; label?: string } = {}
) {
  if (!order.userId) return 0;
  const used = await getMallCashbackUsedForOrder(order.orderNumber);
  const paise = Math.round(used * 100);
  if (paise <= 0) return 0;
  await walletService.creditCash(order.userId, paise, WalletTxType.EARN_CASHBACK, {
    idempotencyKey: opts.reversalKey ? `ORDER_REVERSAL_CASHBACK:${opts.reversalKey}` : `ORDER_CANCEL_CASHBACK:${order.id}`,
    orderId: order.orderNumber,
    description: `Order #${order.orderNumber} ${opts.label ?? "cancelled"} • Cashback restored to Main Account`,
    pool: "MAIN",
  });
  return used;
}
