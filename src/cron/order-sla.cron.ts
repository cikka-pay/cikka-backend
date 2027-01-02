import { sellerWantsWhatsapp } from "../services/sellerChannels.service";
import { restockForOrder } from "../services/stock.service";
import cron from "node-cron";
import { prisma } from "../config/prisma";
import { OrderStatus, NotificationType } from "../generated/prisma/client";
import { metaWhatsAppService } from "../services/meta-whatsapp.service";
import { cancelInShipwayIfBooked, settleOrderCancellation } from "../controllers/orders.controller";
import { createUserNotificationSafely } from "../utils/userNotifications";
import { applySellerStrike } from "../services/sellerOrderOps.service";

/**
 * Checks all PENDING orders and enforces SLA fulfillment rules:
 * 1. Warning Notice: When an order passes `packDeadline` without being packed,
 *    an urgent WhatsApp reminder is sent.
 * 2. Auto-Cancellation: When an order passes `cancellationDeadline` (order time + 48 hours) and
 *    still hasn't shipped (PENDING, or PACKED but never picked up), it is cancelled — in Shipway
 *    first when it was booked — the seller gets a strike and the customer an automatic refund.
 */
export async function checkAndEnforceOrderSLA() {
  const now = new Date();

  // -------------------------------------------------------------------------
  // 1. Process Overdue Orders for Auto-Cancellation (Passed cancellationDeadline)
  // -------------------------------------------------------------------------
  let expiredOrders: any[] = [];
  try {
    expiredOrders = await prisma.order.findMany({
      where: {
        status: { in: [OrderStatus.PENDING, OrderStatus.PACKED] },
        cancellationDeadline: {
          lte: now,
          not: null,
        },
      },
      include: {
        seller: { include: { onboarding: true } },
        items: true,
      },
    });
  } catch (err: any) {
    console.warn(`[Order SLA Cron Warning] Query failed: ${err.message}`);
    return;
  }

  for (const order of expiredOrders) {
    console.log(`[Order SLA Cron] Auto-cancelling expired Order #${order.orderNumber} (Deadline: ${order.cancellationDeadline})`);

    try {
      // A0. Packed (booked in Shipway) but not shipped: cancel the shipment first. If Shipway refuses
      //     (e.g. already picked up), leave the order alone; the next run retries.
      if (order.status === OrderStatus.PACKED) {
        const sw = await cancelInShipwayIfBooked(order);
        if (!sw.ok) {
          console.warn(`[Order SLA Cron] Shipway cancel failed for packed #${order.orderNumber}: ${sw.message}`);
          continue;
        }
      }

      // A. Cancel atomically (skip if it moved on — packed/shipped — in the meantime).
      const { count } = await prisma.order.updateMany({
        where: { id: order.id, status: order.status },
        data: {
          status: OrderStatus.CANCELLED,
          whatsappActionAt: now,
          whatsappActionTaken: "AUTO_CANCEL_SLA_BREACH",
        },
      });
      if (count === 0) continue;

      await restockForOrder(order.orderNumber, (order.items || []) as any).catch(() => {});

      // B. Full buyer refund: money to the original payment method, CI Points / cashback used back to the
      //    Rewards Wallet, rewards earned taken back, seller payout reversed. Idempotent, so if it fails
      //    the next run's retry pass below completes it.
      try {
        await settleOrderCancellation(order, "Auto-cancelled: seller missed the dispatch deadline");
      } catch (refundErr: any) {
        console.error(`[Order SLA Cron] Refund pending for #${order.orderNumber}: ${refundErr.message}`);
      }
      if (order.userId) {
        await createUserNotificationSafely({
          userId: order.userId,
          category: "orders",
          templateKey: "ORDER_SLA_CANCELLED",
          vars: { orderNumber: order.orderNumber },
          title: "Order cancelled: seller didn't ship in time",
          body: `Order #${order.orderNumber} was cancelled because the seller didn't dispatch it in time. Your full refund is on its way.`,
          screen: "orders",
          params: { highlightOrderId: order.id, orderNumber: order.orderNumber },
          actionLabel: "View Orders",
        }).catch(() => null);
      }

      // C. Seller strike (3 strikes suspends the store) + dashboard notice.
      const seller = order.seller;
      const newWarningCount = await applySellerStrike(
        seller.id,
        order.orderNumber,
        order.status === OrderStatus.PACKED
          ? "Order packed but not handed to the courier before the auto-cancel deadline"
          : "Order not packed before the auto-cancel deadline"
      );

      // E. Send WhatsApp Notice to Seller
      const sellerPhone = seller.phone || (seller.onboarding as any)?.signatoryMobile;
      if (sellerPhone && (await sellerWantsWhatsapp(seller.id))) {
        const text = `⚠️ *URGENT: Order #${order.orderNumber} Cancelled & Performance Impacted*\n\n` +
          `Order #${order.orderNumber} was not packed within the required 2-day dispatch window and has been *automatically cancelled*.\n\n` +
          `A non-compliance strike (${newWarningCount}/3) has been recorded against your account. If your store accumulates 3 strikes, your selling privileges will be suspended.\n\n` +
          `Please check your Cikka Seller Dashboard for details.`;

        await metaWhatsAppService.sendTextMessage(sellerPhone, text).catch(() => {});
      }
    } catch (orderErr: any) {
      console.error(`[Order SLA Cron Error] Failed auto-cancelling Order #${order.orderNumber}:`, orderErr.message);
    }
  }
}

/**
 * Initializes the background cron job to enforce Order SLA rules.
 * Runs every 30 minutes.
 */
/**
 * Retry pass: finish refunds for SLA auto-cancelled orders whose refund failed earlier.
 * settleOrderCancellation is idempotent, so already-refunded orders are no-ops.
 */
export async function retryPendingSlaRefunds() {
  const since = new Date(Date.now() - 7 * 86400000);
  const orders = await prisma.order.findMany({
    where: { status: OrderStatus.CANCELLED, whatsappActionTaken: "AUTO_CANCEL_SLA_BREACH", updatedAt: { gte: since } },
    include: { items: true },
    take: 50,
  });
  for (const order of orders) {
    await settleOrderCancellation(order, "Auto-cancelled: seller missed the dispatch deadline").catch((e: any) =>
      console.warn(`[Order SLA Cron] Refund retry for #${order.orderNumber}: ${e.message}`)
    );
  }
}

export function initOrderSLACron() {
  console.log("⏰ [Order SLA Cron] Initializing Order SLA Enforcement Job (Runs every 30 mins)...");

  cron.schedule("*/30 * * * *", async () => {
    try {
      await checkAndEnforceOrderSLA();
      await retryPendingSlaRefunds();
    } catch (err: any) {
      console.error("[Order SLA Cron Uncaught Error]:", err.message);
    }
  });

  // Run initial pass after 15 seconds on startup
  setTimeout(() => {
    checkAndEnforceOrderSLA().catch(() => {});
  }, 15000);
}
