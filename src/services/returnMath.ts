/**
 * Pure money math for per-item returns (flag 67). Everything in integer paise so proportions never drift.
 *
 * Model of an order: itemsSubtotal = sum(unitPrice * qty); extra charges = max(0, totalAmount - itemsSubtotal)
 * (e.g. shipping); cashbackUsed = Mall cashback discount applied to the order (restored to Main, never to the card).
 *  - refund of one return = returned line total - proportional cashback share (+ extra charges only when this return
 *    completes the order, i.e. the whole order has been returned)
 *  - the FINAL return takes the remainder of the cashback so shares always sum to exactly cashbackUsed
 *  - rewards clawback fraction = lineTotal / value-not-yet-returned (final => everything left)
 *  - seller transfer reversal = same proportion of the transfer, final reverses the remainder
 */
export interface ReturnPlanInput {
  orderTotalPaise: number;
  itemsSubtotalPaise: number;
  cashbackUsedPaise: number;
  /** Returned units * unit price. */
  lineTotalPaise: number;
  /** Value of earlier planned returns of this order. */
  returnedValueBeforePaise: number;
  cashbackRestoredBeforePaise: number;
  /** Signed net price delta of an exchange already done on this item: + buyer paid more (separate payment), - buyer was refunded. */
  exchangeNetDeltaPaise?: number;
  /** Total held seller transfer (paise) and what earlier returns already reversed. */
  transferTotalPaise?: number;
  transferReversedBeforePaise?: number;
}

export interface ReturnPlan {
  isFinal: boolean;
  remainingValueBeforePaise: number;
  cashbackSharePaise: number;
  extraChargesPaise: number;
  /** To the ORIGINAL payment. */
  originalRefundPaise: number;
  /** To the exchange delta payment (upgrade money paid earlier). */
  deltaRefundPaise: number;
  transferReversePaise: number;
  /** Reward clawback fraction rewardNum/rewardDen (num >= den means full). */
  rewardNum: number;
  rewardDen: number;
}

export const toPaise = (rupees: unknown) => Math.round((Number(rupees) || 0) * 100);

export function planItemReturn(i: ReturnPlanInput): ReturnPlan {
  const line = Math.max(0, i.lineTotalPaise);
  const subtotal = Math.max(0, i.itemsSubtotalPaise);
  const remaining = Math.max(0, subtotal - Math.max(0, i.returnedValueBeforePaise));
  if (line <= 0 || line > remaining + 1) {
    throw new Error(`Returned value ${line} exceeds the value still returnable on the order (${remaining}).`);
  }
  const isFinal = line >= remaining - 1; // 1 paise rounding tolerance
  const extra = Math.max(0, i.orderTotalPaise - subtotal);
  const cbLeft = Math.max(0, i.cashbackUsedPaise - Math.max(0, i.cashbackRestoredBeforePaise));
  const cashbackShare = isFinal ? cbLeft : Math.min(cbLeft, Math.floor((i.cashbackUsedPaise * line) / Math.max(1, subtotal)));
  const extraRefund = isFinal ? extra : 0;
  const delta = i.exchangeNetDeltaPaise ?? 0;
  const baseCash = Math.max(0, line - cashbackShare + extraRefund);
  // Downgrade already refunded (delta<0): don't pay it twice. Upgrade (delta>0): its own payment is refunded separately.
  const originalRefund = Math.max(0, baseCash - (delta < 0 ? -delta : 0));
  const deltaRefund = delta > 0 ? delta : 0;
  const tTotal = Math.max(0, i.transferTotalPaise ?? 0);
  const tBefore = Math.max(0, i.transferReversedBeforePaise ?? 0);
  const transferReverse = isFinal ? Math.max(0, tTotal - tBefore) : Math.min(Math.max(0, tTotal - tBefore), Math.floor((tTotal * line) / Math.max(1, subtotal)));
  return {
    isFinal, remainingValueBeforePaise: remaining, cashbackSharePaise: cashbackShare, extraChargesPaise: extraRefund,
    originalRefundPaise: originalRefund, deltaRefundPaise: deltaRefund, transferReversePaise: transferReverse,
    rewardNum: isFinal ? remaining : line, rewardDen: remaining,
  };
}

/** Units of an order line that can still be returned (not returned, not in an open return). */
export function availableReturnQty(item: { quantity: number; returnedQty?: number | null }, openQty: number): number {
  return Math.max(0, item.quantity - (item.returnedQty ?? 0) - Math.max(0, openQty));
}

/** Pure: the order is fully returned when every line's returnedQty reached its quantity. */
export function isOrderFullyReturned(items: Array<{ quantity: number; returnedQty?: number | null }>): boolean {
  return items.length > 0 && items.every((i) => (i.returnedQty ?? 0) >= i.quantity);
}

/** Exchange price delta (paise) for swapping an item line: (new unit price - old unit price) * quantity. */
export function exchangeDeltaPaise(oldUnitPrice: number | string, newUnitPrice: number | string, quantity: number): number {
  return (toPaise(newUnitPrice) - toPaise(oldUnitPrice)) * Math.max(1, quantity);
}
