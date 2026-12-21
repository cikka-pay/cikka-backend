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
      }
    }
  } catch (e: any) {
    // Could not finish: release the marker so a retry can run, and surface the error.
    await prisma.webhookEvent.deleteMany({ where: { provider: PROVIDER, eventId: orderNumber } }).catch(() => {});
    throw e;
  }
  return true;
}

export async function restockForOrder(orderNumber: string, lines: Line[]): Promise<boolean> {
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
