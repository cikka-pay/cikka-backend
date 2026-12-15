/**
 * Cikka Mall cashback — the ONLY thing cashback can be used for.
 *
 * Cikka does not hold a PPI licence, so cashback is NOT money: it can never be withdrawn,
 * transferred to a bank account / UPI, or used for bill payments. It is a discount the buyer
 * can apply on Cikka Mall purchases, nothing else.
 *
 * Flow:
 *  1. /mall/quote shows the discount (computeMallCashbackDiscount).
 *  2. After the payment is verified, redeemMallCashback debits exactly the discount the buyer
 *     actually received (server-checked against the captured amount), split per order.
 *  3. If an order is cancelled, restoreMallCashbackForOrder puts that order's share back.
 */
import { prisma } from "../config/prisma";
import { WalletTxType } from "../generated/prisma/client";
import { DEFAULT_SETTLEMENT_CONFIG } from "./settlementCalculator.service";
import { walletService } from "./wallet.service";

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

/** Items subtotal priced from the database, exactly like /mall/quote does. */
export async function priceMallItems(items: any[]): Promise<number> {
  let subtotal = 0;
  for (const item of Array.isArray(items) ? items : []) {
    const qty = Math.max(1, Math.round(Number(item?.qty ?? item?.quantity) || 1));
    const productId = item?.productId || item?.id;
    const product = productId
      ? await prisma.product.findUnique({ where: { id: String(productId) }, select: { price: true } }).catch(() => null)
      : null;
    const unit = product ? Number(product.price) : Number(item?.unit_price ?? item?.price ?? 0);
    subtotal += (Number.isFinite(unit) ? unit : 0) * qty;
  }
  return round2(subtotal);
}

const cashbackKeyForOrder = (orderNumber: string) => `MALL_CASHBACK:${orderNumber}`;

/**
 * Debit the cashback a buyer used on a verified Mall payment.
 * The amount is never taken from the client: it is the gap between the server-priced total
 * and what Razorpay actually captured, capped by the cashback rule and the live balance.
 * Idempotent per order, so a retried verify can't debit twice.
 */
export async function redeemMallCashback(params: {
  userId?: string | null;
  useCashback: boolean;
  items: any[];
  paidAmountPaise?: number;
  processedOrders: Array<{ order_number: string; gross_amount?: number }>;
}): Promise<{ cashbackUsed: number }> {
  const { userId, useCashback, items, paidAmountPaise, processedOrders } = params;
  if (!userId || !useCashback || paidAmountPaise === undefined || processedOrders.length === 0) {
    return { cashbackUsed: 0 };
  }

  const subtotal = await priceMallItems(items);
  const platformFeeTotal = round2(
    DEFAULT_SETTLEMENT_CONFIG.customerPlatformFee * (1 + DEFAULT_SETTLEMENT_CONFIG.gstRate / 100)
  );
  const fullPrice = round2(subtotal + platformFeeTotal);
  const discountGiven = Math.max(0, round2(fullPrice - paidAmountPaise / 100));
  if (discountGiven <= 0) return { cashbackUsed: 0 };

  const balance = await walletService.getBalance(userId);
  const allowed = computeMallCashbackDiscount(subtotal, balance.cashRupees);
  const usedPaise = Math.round(Math.min(discountGiven, allowed) * 100);
  if (usedPaise <= 0) return { cashbackUsed: 0 };

  // Split across the per-seller orders by value, so each order can be restored on its own.
  const weights = processedOrders.map((o) => Math.max(0, Number(o.gross_amount) || 0));
  const totalWeight = weights.reduce((a, b) => a + b, 0) || processedOrders.length;
  let remaining = usedPaise;
  for (let i = 0; i < processedOrders.length; i++) {
    const isLast = i === processedOrders.length - 1;
    const share = isLast
      ? remaining
      : Math.floor((usedPaise * (weights[i] || (totalWeight === processedOrders.length ? 1 : 0))) / totalWeight);
    remaining -= share;
    if (share <= 0) continue;
    const orderNumber = processedOrders[i].order_number;
    try {
      await walletService.debitCash(userId, share, WalletTxType.CASHBACK_REDEEM, {
        idempotencyKey: cashbackKeyForOrder(orderNumber),
        orderId: orderNumber,
        description: `Cashback used on Cikka Mall order #${orderNumber}`,
      });
    } catch (err: any) {
      console.error(`[MallCashback] Could not debit ₹${(share / 100).toFixed(2)} for #${orderNumber}: ${err?.message}`);
    }
  }
  return { cashbackUsed: usedPaise / 100 };
}

/** Cashback (₹) that was used on this order, from the ledger. */
export async function getMallCashbackUsedForOrder(orderNumber: string): Promise<number> {
  const entry = await prisma.loyaltyLedger.findUnique({
    where: { idempotencyKey: cashbackKeyForOrder(orderNumber) },
    select: { cashPaiseDelta: true },
  });
  return entry ? Math.abs(entry.cashPaiseDelta) / 100 : 0;
}

/** Put the cashback used on a cancelled order back into the buyer's Rewards Wallet (idempotent). */
export async function restoreMallCashbackForOrder(order: { id: string; orderNumber: string; userId: string | null }) {
  if (!order.userId) return 0;
  const used = await getMallCashbackUsedForOrder(order.orderNumber);
  const paise = Math.round(used * 100);
  if (paise <= 0) return 0;
  await walletService.creditCash(order.userId, paise, WalletTxType.EARN_CASHBACK, {
    idempotencyKey: `ORDER_CANCEL_CASHBACK:${order.id}`,
    orderId: order.orderNumber,
    description: `Order #${order.orderNumber} cancelled • Cashback restored to Rewards Wallet`,
  });
  return used;
}
