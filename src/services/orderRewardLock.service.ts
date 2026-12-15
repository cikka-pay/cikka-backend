import { prisma } from "../config/prisma";
import { OrderStatus } from "../generated/prisma/client";

/**
 * Early-redemption lock for Cikka Mall orders.
 *
 * Mall rewards are credited right after payment. If the buyer REDEEMS CI Points from the Rewards
 * Wallet while some of their orders are still in transit or inside the 7-day return window, those
 * orders get Return & Cancellation locked (Replacement / Exchange stays available) — the Wallet's
 * caution sheet tells them this before they confirm.
 *
 * Buyers who don't redeem are never locked: returns, cancellations and refunds work as normal.
 */
export const RETURN_WINDOW_DAYS = 7;
const IN_TRANSIT: OrderStatus[] = [OrderStatus.PENDING, OrderStatus.PACKED, OrderStatus.SHIPPED];

/** Orders that the Wallet shows as "protected" right now (server-side, not trusted from the app). */
export async function findProtectedOrders(userId: string) {
  const windowStart = new Date(Date.now() - RETURN_WINDOW_DAYS * 86_400_000);
  return prisma.order.findMany({
    where: {
      userId,
      rewardLockedAt: null,
      OR: [
        { status: { in: IN_TRANSIT } },
        { status: OrderStatus.DELIVERED, OR: [{ deliveredAt: null }, { deliveredAt: { gte: windowStart } }] },
      ],
    },
    select: { id: true, orderNumber: true },
  });
}

/** Lock every currently-protected order of this user. Returns the locked order numbers. */
export async function lockProtectedOrdersAfterRedemption(userId: string): Promise<string[]> {
  const orders = await findProtectedOrders(userId);
  if (!orders.length) return [];
  await prisma.order.updateMany({
    where: { id: { in: orders.map((o) => o.id) }, rewardLockedAt: null },
    data: { rewardLockedAt: new Date() },
  });
  return orders.map((o) => o.orderNumber);
}

export const REWARD_LOCKED_ERROR = {
  code: "REWARD_LOCKED",
  error:
    "Return & cancellation are locked for this order because CI Points were redeemed while it was in transit / in its return window. Replacement & warranty are still available.",
};
