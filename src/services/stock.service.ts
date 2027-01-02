/**
 * Stock bookkeeping for orders, exactly once per order.
 *
 * Before this existed stock was only ever checked (checkoutGuard) and never decremented on a sale, while
 * cancellations added it back, so stock drifted upward and sold-out items kept selling.
 *
 *  - decrementStockForOrder: called when an order is first created. A marker row (webhook_events,
 *    provider "stock") makes it run once even if the payment confirmation is replayed.
 *  - restockForOrder: called when an order is cancelled / auto-cancelled. It only adds stock back if the
 *    marker exists (so orders created before this change do not inflate stock) and removes the marker so
 *    a second cancellation cannot restock twice.
 * Stock lives on the variant when the line has a variantId, otherwise on the product (same rule the
 * checkout guard uses).
 */
import { prisma } from "../config/prisma";

const PROVIDER = "stock";

/** Mirror the order into the seller's own store (if connected). Never fails the order. */
async function tellStore(action: "queueStoreOrder" | "cancelStoreOrder", orderNumber: string): Promise<void> {
  if (process.env.NODE_ENV === "test") return;
  try {
    await Promise.all([import("./shopifyStore.adapter"), import("./woocommerce.service")]);
    const sync = await import("./storeSync.service");
    // Do not hold the buyer's checkout for a slow store; the cron retries.
    void sync[action](orderNumber).catch((e: any) => console.warn(`[StoreSync] ${action} ${orderNumber}: ${e?.message}`));
  } catch (e: any) {
    console.warn(`[StoreSync] ${action} ${orderNumber}: ${e?.message}`);
  }
}

type Line = { productId: string; variantId?: string | null; quantity?: number; qty?: number };
const qtyOf = (l: Line) => Math.max(1, Math.round(Number(l.quantity ?? l.qty) || 1));

export async function decrementStockForOrder(orderNumber: string, lines: Line[]): Promise<boolean> {
  try {
    await prisma.webhookEvent.create({ data: { provider: PROVIDER, eventId: orderNumber, event: "decrement" } });
  } catch (e: any) {
    if (e?.code === "P2002") return false; // already decremented for this order
    throw e;
  }
  try {
    for (const l of lines) {
      const qty = qtyOf(l);
      const where = l.variantId ? { id: l.variantId, stockQty: { gte: qty } } : { id: l.productId, stockQty: { gte: qty } };
      const res = l.variantId
        ? await prisma.productVariant.updateMany({ where, data: { stockQty: { decrement: qty } } })
        : await prisma.product.updateMany({ where, data: { stockQty: { decrement: qty } } });
      if (res.count === 0) {
        // Sold out between the checkout check and now: never go negative; flag it for the seller/ops.
        console.error(`[Stock][ALERT] oversold: order ${orderNumber} product ${l.productId}${l.variantId ? ` variant ${l.variantId}` : ""} qty ${qty}`);
        if (l.variantId) await prisma.productVariant.updateMany({ where: { id: l.variantId, stockQty: { gt: 0 } }, data: { stockQty: 0 } });
        else await prisma.product.updateMany({ where: { id: l.productId, stockQty: { gt: 0 } }, data: { stockQty: 0 } });
      } else {
        await notifyLowStock(l, qty);
      }
    }
  } catch (e: any) {
    // Could not finish: release the marker so a retry can run, and surface the error.
    await prisma.webhookEvent.deleteMany({ where: { provider: PROVIDER, eventId: orderNumber } }).catch(() => {});
    throw e;
  }
  await tellStore("queueStoreOrder", orderNumber);
  return true;
}

/** Seller notice when a sale takes stock down to the low-stock threshold (once per crossing). Never fails the order. */
async function notifyLowStock(l: Line, sold: number): Promise<void> {
  try {
    const product = await prisma.product.findUnique({
      where: { id: l.productId },
      select: { sellerId: true, name: true, stockQty: true, lowStockThreshold: true },
    });
    if (!product) return;
    const variant = l.variantId ? await prisma.productVariant.findUnique({ where: { id: l.variantId }, select: { stockQty: true } }) : null;
    const left = variant ? variant.stockQty : product.stockQty;
    const threshold = product.lowStockThreshold;
    const becameLow = left <= threshold && left + sold > threshold;
    const soldOut = left <= 0 && left + sold > 0;
    if (!becameLow && !soldOut) return;
    await prisma.notification.create({
      data: {
        sellerId: product.sellerId,
        type: "INVENTORY",
        title: soldOut ? `Out of stock: ${product.name}` : `Low stock: ${product.name}`,
        body: soldOut ? "This item has sold out. Restock it to keep selling." : `Only ${left} left. Restock soon to avoid missing orders.`,
        metadata: { productId: l.productId },
      },
    });
  } catch (e: any) {
    console.warn(`[Stock] low-stock notice failed for product ${l.productId}: ${e?.message}`);
  }
}

export async function restockForOrder(orderNumber: string, lines: Line[]): Promise<boolean> {
  await tellStore("cancelStoreOrder", orderNumber);
  const claimed = await prisma.webhookEvent.deleteMany({ where: { provider: PROVIDER, eventId: orderNumber } });
  if (claimed.count !== 1) return false; // never decremented (older order) or already restocked
  for (const l of lines) {
    const qty = qtyOf(l);
    try {
      if (l.variantId) await prisma.productVariant.update({ where: { id: l.variantId }, data: { stockQty: { increment: qty } } });
      else await prisma.product.update({ where: { id: l.productId }, data: { stockQty: { increment: qty } } });
    } catch (e: any) {
      console.warn(`[Stock] restock failed order ${orderNumber} product ${l.productId}: ${e?.message}`);
    }
  }
  return true;
}
