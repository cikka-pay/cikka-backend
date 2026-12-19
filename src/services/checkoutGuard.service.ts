/**
 * Flag 30 / N7 / 43: what may be sold at checkout.
 * A product must exist, be ACTIVE, have stock, belong to a non-suspended seller and (in production)
 * have a weight so shipping can be quoted. Used by the Mall quote, create-order and C-Cart redemption.
 */
import { prisma } from "../config/prisma";
import { config } from "../config/env";

export class CheckoutError extends Error {
  constructor(public code: "PRODUCT_UNAVAILABLE" | "PRODUCT_WEIGHT_MISSING", message: string, public httpStatus = 409) {
    super(message);
  }
}

export interface CartLineRef { productId?: any; id?: any; product_id?: any; variantId?: any; variant_id?: any; qty?: any; quantity?: any }

export async function assertCartPurchasable(items: CartLineRef[], opts: { requireWeight?: boolean } = {}): Promise<void> {
  const requireWeight = opts.requireWeight ?? config.isProduction;
  const lines = (Array.isArray(items) ? items : []).map((it) => ({
    productId: String(it?.productId || it?.product_id || it?.id || ""),
    variantId: it?.variantId || it?.variant_id ? String(it.variantId || it.variant_id) : null,
    qty: Math.max(1, Math.round(Number(it?.qty ?? it?.quantity) || 1)),
  }));
  const ids = [...new Set(lines.map((l) => l.productId).filter(Boolean))];
  let products: any[] = [];
  try {
    products = ids.length
    ? await prisma.product.findMany({
        where: { id: { in: ids } },
        select: {
          id: true, name: true, status: true, stockQty: true, weightGrams: true,
          variants: { select: { id: true, stockQty: true } },
          seller: { select: { isSuspended: true } },
        },
      })
    : [];
  } catch (e: any) {
    // Fail closed in production; dev/test without a reachable catalogue keeps the legacy behaviour.
    if (config.isProduction) throw e;
    console.warn(`[CheckoutGuard] catalogue lookup failed (${e?.message}); skipped outside production.`);
    return;
  }
  const byId = new Map(products.map((p) => [p.id, p]));
  const qtyByProduct = new Map<string, number>();

  for (const l of lines) {
    const p = byId.get(l.productId);
    if (!p) {
      // Dev/test keeps demo items without a catalogue row; production never sells an unknown product.
      if (config.isProduction) throw new CheckoutError("PRODUCT_UNAVAILABLE", "An item in your bag is no longer available. Please remove it and try again.");
      continue;
    }
    if (p.status !== "ACTIVE" || !p.seller || p.seller.isSuspended) {
      throw new CheckoutError("PRODUCT_UNAVAILABLE", `"${p.name}" is no longer available. Please remove it from your bag.`);
    }
    const variant = l.variantId ? p.variants.find((v: any) => v.id === l.variantId) : null;
    if (l.variantId && !variant) throw new CheckoutError("PRODUCT_UNAVAILABLE", `"${p.name}" is no longer available in that option.`);
    const want = (qtyByProduct.get(l.productId + (l.variantId || "")) || 0) + l.qty;
    qtyByProduct.set(l.productId + (l.variantId || ""), want);
    const stock = Number(variant ? variant.stockQty : p.stockQty);
    if (!(stock >= want)) {
      throw new CheckoutError("PRODUCT_UNAVAILABLE", stock > 0 ? `Only ${stock} of "${p.name}" left in stock.` : `"${p.name}" is out of stock.`);
    }
    if (requireWeight && !(Number(p.weightGrams) > 0)) {
      console.error(`[Checkout][ALERT] product ${p.id} "${p.name}" has no weight; shipping cannot be quoted. Backfill weightGrams.`);
      throw new CheckoutError("PRODUCT_WEIGHT_MISSING", `"${p.name}" can't be shipped right now. Please try again later.`);
    }
  }
}

/** Sends the checkout error as JSON; returns true when `e` was one. */
export function sendCheckoutError(res: any, e: any): boolean {
  if (e instanceof CheckoutError) {
    res.status(e.httpStatus).json({ success: false, code: e.code, error: e.message });
    return true;
  }
  return false;
}
