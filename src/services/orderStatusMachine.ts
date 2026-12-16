/**
 * Order status rules shared by the Shipway webhook, seller status updates and cancellations.
 *
 *   PENDING → PACKED → SHIPPED → DELIVERED → (RETURNED | EXCHANGE)
 *   PENDING / PACKED → CANCELLED          (before dispatch)
 *   SHIPPED → RETURNED                    (RTO: courier returned it to the seller)
 *
 * Status never moves backwards (e.g. a late "in transit" event can't undo DELIVERED), and
 * CANCELLED / RETURNED are final.
 */
import { prisma } from "../config/prisma";
import { OrderStatus } from "../generated/prisma/client";
import { razorpayRouteService } from "./razorpayRoute.service";

const ALLOWED: Record<OrderStatus, OrderStatus[]> = {
  [OrderStatus.PENDING]: [OrderStatus.PACKED, OrderStatus.SHIPPED, OrderStatus.CANCELLED],
  [OrderStatus.PACKED]: [OrderStatus.SHIPPED, OrderStatus.CANCELLED],
  [OrderStatus.SHIPPED]: [OrderStatus.DELIVERED, OrderStatus.RETURNED],
  [OrderStatus.DELIVERED]: [OrderStatus.RETURNED, OrderStatus.EXCHANGE],
  [OrderStatus.EXCHANGE]: [OrderStatus.DELIVERED, OrderStatus.RETURNED],
  [OrderStatus.CANCELLED]: [],
  [OrderStatus.RETURNED]: [],
};

export function canTransition(from: OrderStatus, to: OrderStatus): boolean {
  if (from === to) return true; // idempotent re-delivery of the same status
  return ALLOWED[from]?.includes(to) ?? false;
}

export const T_PLUS_HOLD_DAYS = 7;

/**
 * Start the T+7 payout hold for ONE delivered order. Only that order's own settlement(s) are touched:
 * matched by orderId / orderNumber, never by seller.
 */
export async function startDeliveryHold(order: { id: string; orderNumber: string }, deliveredAt: Date) {
  const settlements = await prisma.settlement.findMany({
    where: { OR: [{ orderId: order.id }, { orderNumber: order.orderNumber }] },
  });
  let holdUntil = new Date(deliveredAt.getTime() + T_PLUS_HOLD_DAYS * 86400000);
  for (const s of settlements) {
    // Seller's settlement cycle (T+7 / T+14) is stored on the settlement's ledger breakdown.
    const days = Number((s as any).ledgerBreakdown?.holdDays) === 14 ? 14 : T_PLUS_HOLD_DAYS;
    holdUntil = new Date(deliveredAt.getTime() + days * 86400000);
    await prisma.settlement
      .update({ where: { id: s.id }, data: { holdUntil, payoutDate: holdUntil } })
      .catch((e) => console.warn(`[DeliveryHold] settlement ${s.id}: ${e.message}`));
    if (s.razorpayTransferId && s.transferStatus === "ON_HOLD") {
      await razorpayRouteService
        .updateTransferHoldUntil(s.razorpayTransferId, holdUntil)
        .catch((e: any) => console.warn(`[DeliveryHold] Razorpay hold for #${order.orderNumber}: ${e.message}`));
    }
  }
  return holdUntil;
}
