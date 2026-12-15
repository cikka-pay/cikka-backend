/**
 * Seller-side order operations shared by checkout, the seller dashboard, WhatsApp and the SLA cron:
 *  - notifySellerNewOrder: dashboard notification + WhatsApp alert (Pack Order / Cancel Order buttons)
 *  - applySellerStrike:    non-compliance strike; 3 strikes suspends the store
 */
import { prisma } from "../config/prisma";
import { NotificationType } from "../generated/prisma/client";
import { metaWhatsAppService } from "./meta-whatsapp.service";
import { orderSlaService } from "./order-sla.service";

export const MAX_SELLER_STRIKES = 3;

/** Alert the seller about a new paid order: dashboard + WhatsApp (never throws). */
export async function notifySellerNewOrder(orderId: string, opts?: { dashboard?: boolean }): Promise<void> {
  try {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: {
        items: { include: { product: { select: { name: true, sku: true } } } },
        seller: { include: { onboarding: true } },
      },
    });
    if (!order) return;

    const qty = order.items.reduce((n, it) => n + (it.quantity || 0), 0);
    const first = order.items[0]?.product;
    const productName = order.items.length > 1 ? `${first?.name || "Item"} + ${order.items.length - 1} more` : first?.name || "Item";
    const sku = order.items.map((it) => it.product?.sku).filter(Boolean).join(", ") || "N/A";
    const sla = orderSlaService.calculateSlaDeadlines(order.createdAt);

    if (order.whatsappNotifiedAt) return; // already alerted (e.g. replayed payment confirmation)

    if (opts?.dashboard !== false) await prisma.notification
      .create({
        data: {
          sellerId: order.sellerId,
          type: NotificationType.ORDER,
          title: `New Order: #${order.orderNumber}`,
          body: `${qty} item(s): ${productName} (SKU ${sku}). Pack by ${sla.packDeadlineFormatted}; auto-cancels on ${sla.cancellationDeadlineFormatted}.`,
          metadata: { orderNumber: order.orderNumber, orderId: order.id },
        },
      })
      .catch(() => {});

    const sellerPhone = order.seller?.phone || (order.seller?.onboarding as any)?.signatoryMobile;
    if (sellerPhone) {
      const sent = await metaWhatsAppService.sendNewOrderAlert({
        sellerPhone,
        sellerName: order.seller?.businessName || "Seller",
        orderNumber: order.orderNumber,
        quantity: qty,
        productName,
        skuId: sku,
        packDeadlineFormatted: sla.packDeadlineFormatted,
        cancellationDeadlineFormatted: sla.cancellationDeadlineFormatted,
      });
      if (sent.success) {
        await prisma.order
          .update({ where: { id: order.id }, data: { whatsappNotifiedAt: new Date(), whatsappMessageId: sent.messageId || null } })
          .catch(() => {});
      }
    }
  } catch (err: any) {
    console.warn(`[notifySellerNewOrder] ${orderId}: ${err?.message}`);
  }
}

/** Record a non-compliance strike; the 3rd strike suspends the store. Returns the new strike count. */
export async function applySellerStrike(sellerId: string, orderNumber: string, reason: string): Promise<number> {
  const seller = await prisma.seller.findUnique({ where: { id: sellerId } });
  if (!seller) return 0;
  const strikes = Math.min(MAX_SELLER_STRIKES, (seller.warningCount || 0) + 1);
  const suspend = strikes >= MAX_SELLER_STRIKES;
  const now = new Date();
  await prisma.seller.update({
    where: { id: sellerId },
    data: {
      warningCount: strikes,
      isSuspended: suspend ? true : seller.isSuspended,
      suspendedAt: suspend && !seller.suspendedAt ? now : seller.suspendedAt,
      suspensionReason: suspend
        ? `Store suspended: non-compliance strike ${strikes}/${MAX_SELLER_STRIKES} (${reason}, Order #${orderNumber}).`
        : seller.suspensionReason,
    },
  });
  await prisma.notification
    .create({
      data: {
        sellerId,
        type: NotificationType.ORDER,
        title: `⚠️ Strike ${strikes}/${MAX_SELLER_STRIKES}: Order #${orderNumber}`,
        body: `${reason}. ${suspend ? "Your store has been suspended." : `At ${MAX_SELLER_STRIKES} strikes your store is suspended.`}`,
        metadata: { orderNumber, reason, warningCount: strikes },
      },
    })
    .catch(() => {});
  return strikes;
}
