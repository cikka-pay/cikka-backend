/**
 * Keeps imported products and Cikka Mall orders in step with the seller's own store.
 *
 * Stock is copied as an absolute number from the store, minus units Cikka has sold that the store does not
 * know about yet (order push pending or failed), so a sync can never put sold stock back on sale.
 * Title / description / price are copied only when they changed IN THE STORE (compared with the last
 * snapshot), and go through the normal listing rules: live prices and reviewed text wait for admin approval.
 */
import { prisma } from "../config/prisma";
import { commitRows, planRow, type NormalizedRow } from "./productBulkImport.service";

export type Platform = "SHOPIFY" | "WOOCOMMERCE";

export interface ExternalVariant { externalId: string; inventoryItemId?: string; options: Record<string, string> }
export interface ExternalProduct {
  externalId: string;
  row: NormalizedRow;
  variants: ExternalVariant[];
  /** The store does not count stock for this product: leave Cikka's number alone. */
  stockUntracked?: boolean;
  /** One stock pool shared by every size / colour. */
  sharedStock?: number;
}

export interface ExternalOrder {
  orderNumber: string;
  customerName: string;
  phone: string;
  address: string;
  city: string;
  pincode: string;
  lines: { productExternalId: string; variantExternalId: string; quantity: number; unitPrice: number }[];
}

export interface StoreAdapter {
  platform: Platform;
  connectedSellers(): Promise<string[]>;
  isConnected(sellerId: string): Promise<boolean>;
  fetchProducts(sellerId: string): Promise<ExternalProduct[]>;
  fetchProduct(sellerId: string, externalId: string): Promise<ExternalProduct | null>;
  /** Must return the existing order instead of creating a second one when called again for the same orderNumber. */
  createOrder(sellerId: string, order: ExternalOrder): Promise<string>;
  cancelOrder(sellerId: string, externalOrderId: string): Promise<void>;
}

/** Thrown when retrying cannot help (the seller has to act). */
export class NeedsAttention extends Error {}

const adapters = new Map<Platform, StoreAdapter>();
export const registerStoreAdapter = (a: StoreAdapter) => adapters.set(a.platform, a);
const adapterFor = (p: string) => {
  const a = adapters.get(p as Platform);
  if (!a) throw new Error(`No store adapter for ${p}`);
  return a;
};

const skuOf = (row: NormalizedRow) => String(row.fields.sku || "").trim().toUpperCase();
const snapshotOf = (row: NormalizedRow) => ({
  name: row.fields.name || "",
  description: row.fields.description || "",
  price: row.fields.price || "",
  mrp: row.fields.mrp || "",
});
const key = (type: string, value: string) => `${type}\u0000${value}`.toLowerCase();

/** Units sold on Cikka that the store has not been told about. */
async function reservedUnits(productId: string, platform: Platform) {
  const pushes = await prisma.storeOrderPush.findMany({
    where: { platform, status: { in: ["PENDING", "NEEDS_ATTENTION"] } },
    select: { orderId: true },
  });
  const items = pushes.length
    ? await prisma.orderItem.findMany({
        where: {
          productId,
          orderId: { in: pushes.map((p) => p.orderId) },
          order: { status: { notIn: ["CANCELLED", "DELIVERED"] } },
        },
        select: { quantity: true, variantId: true },
      })
    : [];
  const byVariant = new Map<string, number>();
  let total = 0;
  for (const i of items) {
    total += i.quantity;
    if (i.variantId) byVariant.set(i.variantId, (byVariant.get(i.variantId) || 0) + i.quantity);
  }
  return { total, byVariant };
}

/** Apply one store product to the Cikka product it mirrors. Products the seller never imported are ignored. */
export async function applyStoreProduct(sellerId: string, platform: Platform, ext: ExternalProduct): Promise<boolean> {
  let link = await prisma.storeProductLink.findUnique({
    where: { sellerId_platform_externalId: { sellerId, platform, externalId: ext.externalId } },
  });
  const product = await prisma.product.findFirst({
    where: link ? { id: link.productId, sellerId } : { sellerId, sku: skuOf(ext.row) },
    include: { variants: true },
  });
  if (!product) return false;

  const next = snapshotOf(ext.row);
  const previous = (link?.snapshot as Record<string, string> | undefined) ?? next;
  const data = { productId: product.id, variants: ext.variants as any };
  link = await prisma.storeProductLink.upsert({
    where: { sellerId_platform_externalId: { sellerId, platform, externalId: ext.externalId } },
    update: data,
    create: { sellerId, platform, externalId: ext.externalId, ...data, snapshot: previous },
  });

  // Text and price: only what the store actually changed.
  const changed = (Object.keys(next) as (keyof typeof next)[]).filter((k) => next[k] && next[k] !== previous[k]);
  let applied = true;
  if (changed.length) {
    // Only the changed fields go to the listing rules, so nothing else the seller set on Cikka is touched.
    const edit: Record<string, any> = { sku: product.sku };
    if (changed.includes("name")) edit.name = next.name;
    if (changed.includes("description")) edit.description = next.description;
    if (changed.includes("price") && Number(next.price) > 0) edit.price = Number(next.price);
    if (changed.includes("mrp") && Number(next.mrp) > 0) edit.mrp = Number(next.mrp);
    const price = edit.price ?? Number(product.price);
    if (price > Number(edit.mrp ?? product.mrp ?? price)) edit.mrp = price;

    const { plan, errors } = planRow(edit as any, product as any, { sellerId });
    if (!plan) {
      applied = false; // e.g. a price request is already waiting: keep the old snapshot and try again next time
      console.warn(`[StoreSync] ${product.sku}: ${errors.map((e) => e.message).join("; ")}`);
    } else {
      await commitRows(prisma as any, sellerId, [
        { row: 2, sku: product.sku, action: "update", errors: [], warnings: [], data: {}, plan },
      ]);
      await prisma.notification.create({
        data: {
          sellerId,
          type: "INVENTORY",
          title: `Updated from your store: ${product.name}`,
          body: plan.priceRequest ? "The new price is waiting for admin approval." : "Product details were updated. Reviewed fields wait for admin approval.",
          metadata: { productId: product.id },
        },
      });
    }
  }
  if (applied) await prisma.storeProductLink.update({ where: { id: link.id }, data: { snapshot: next } });

  await applyStock(product, platform, ext);
  return true;
}

async function applyStock(
  product: { id: string; variants: { id: string; typeName: string; value: string }[] },
  platform: Platform,
  ext: ExternalProduct,
) {
  if (ext.stockUntracked) return;
  const reserved = await reservedUnits(product.id, platform);
  const setProduct = (qty: number) => prisma.product.update({ where: { id: product.id }, data: { stockQty: Math.max(0, Math.floor(qty)) } });
  const setVariant = (id: string, qty: number) => prisma.productVariant.update({ where: { id }, data: { stockQty: Math.max(0, Math.floor(qty)) } });

  if (ext.sharedStock !== undefined) {
    for (const v of product.variants) await setVariant(v.id, ext.sharedStock - reserved.total);
    await setProduct(ext.sharedStock - reserved.total);
    return;
  }

  const incoming = new Map((ext.row.variants || []).map((v) => [key(v.typeName, v.value), v.stockQty]));
  if (product.variants.length && incoming.size) {
    // Nothing lines up (choices named differently): better to leave stock than to zero the product.
    if (!product.variants.some((v) => incoming.has(key(v.typeName, v.value)))) return;
    let total = 0;
    for (const v of product.variants) {
      const left = Math.max(0, (incoming.get(key(v.typeName, v.value)) ?? 0) - (reserved.byVariant.get(v.id) || 0));
      total += left;
      await setVariant(v.id, left);
    }
    // With several options each choice repeats the total, so average the options' sums.
    await setProduct(total / new Set(product.variants.map((v) => v.typeName)).size);
    return;
  }

  // Cikka has sizes but the store item has none: there is no way to split the number.
  const stock = Number(ext.row.fields.stock_qty);
  if (!product.variants.length && ext.row.fields.stock_qty !== "" && Number.isFinite(stock)) await setProduct(stock - reserved.total);
}

/** Re-read the whole store. Used by "Sync now", after an import, and by the safety-net cron. */
export async function syncStore(sellerId: string, platform: Platform): Promise<{ synced: number }> {
  let synced = 0;
  for (const ext of await adapterFor(platform).fetchProducts(sellerId)) {
    try {
      if (await applyStoreProduct(sellerId, platform, ext)) synced++;
    } catch (e: any) {
      console.warn(`[StoreSync] ${platform} product ${ext.externalId} failed: ${e?.message}`);
    }
  }
  return { synced };
}

export async function syncOneProduct(sellerId: string, platform: Platform, externalId: string): Promise<void> {
  const ext = await adapterFor(platform).fetchProduct(sellerId, externalId);
  if (ext) await applyStoreProduct(sellerId, platform, ext);
}

export async function syncAllStores(): Promise<void> {
  for (const a of adapters.values()) {
    for (const sellerId of await a.connectedSellers()) {
      await syncStore(sellerId, a.platform).catch((e) => console.warn(`[StoreSync] ${a.platform} ${sellerId}: ${e?.message}`));
    }
  }
}

// ── order push ───────────────────────────────────────────────────────────────

/**
 * Cikka stores one choice per option while stores sell combinations, so the exact store item is only known
 * when the ordered choice leaves a single candidate.
 */
export function matchVariant(
  variants: ExternalVariant[],
  chosen: { typeName: string; value: string } | null,
): ExternalVariant | null {
  if (variants.length === 1) return variants[0];
  if (!chosen) return null;
  const want = chosen.value.trim().toLowerCase();
  const hits = variants.filter((v) =>
    Object.entries(v.options).some(([t, val]) => t.toLowerCase() === chosen.typeName.toLowerCase() && val.trim().toLowerCase() === want),
  );
  return hits.length === 1 ? hits[0] : null;
}

/** Called once per new Cikka order (after stock is taken). */
export async function queueStoreOrder(orderNumber: string): Promise<void> {
  const order = await prisma.order.findUnique({ where: { orderNumber }, include: { items: true } });
  if (!order || order.isReplacement) return;
  const links = await prisma.storeProductLink.findMany({
    where: { sellerId: order.sellerId, productId: { in: order.items.map((i) => i.productId) } },
    select: { platform: true },
  });
  for (const platform of new Set(links.map((l) => l.platform))) {
    if (!(await adapterFor(platform).isConnected(order.sellerId))) continue;
    const push = await prisma.storeOrderPush.upsert({
      where: { orderId_platform: { orderId: order.id, platform } },
      update: {},
      create: { orderId: order.id, sellerId: order.sellerId, platform },
    });
    await pushOrder(push.id);
  }
}

async function buildOrder(orderId: string, platform: string): Promise<ExternalOrder> {
  const order = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true } });
  const lines: ExternalOrder["lines"] = [];
  for (const item of order.items) {
    const link = await prisma.storeProductLink.findFirst({
      where: { sellerId: order.sellerId, platform, productId: item.productId },
    });
    if (!link) continue; // a Cikka-only product: nothing to create in the store
    const chosen = item.variantId
      ? await prisma.productVariant.findUnique({ where: { id: item.variantId }, select: { typeName: true, value: true } })
      : null;
    const variant = matchVariant(link.variants as unknown as ExternalVariant[], chosen);
    if (!variant) throw new NeedsAttention("The exact store variant (size / colour combination) could not be identified");
    lines.push({
      productExternalId: link.externalId,
      variantExternalId: variant.externalId,
      quantity: item.quantity,
      unitPrice: Number(item.unitPrice),
    });
  }
  return {
    orderNumber: order.orderNumber,
    customerName: order.customerName.replace(/\s*\([^)]*\)\s*$/, "") || "Cikka Customer",
    phone: order.customerPhone || "",
    address: order.shippingAddress || "",
    city: (order.customerCity || "").replace(/\s*\([^)]*\)\s*$/, ""),
    pincode: order.pincode || "",
    lines,
  };
}

const MAX_ATTEMPTS = 8;

async function attention(push: { id: string; sellerId: string; orderId: string; platform: string }, reason: string) {
  await prisma.storeOrderPush.update({ where: { id: push.id }, data: { status: "NEEDS_ATTENTION", error: reason.slice(0, 300) } });
  const order = await prisma.order.findUnique({ where: { id: push.orderId }, select: { orderNumber: true } });
  await prisma.notification.create({
    data: {
      sellerId: push.sellerId,
      type: "ORDER",
      title: `Add order ${order?.orderNumber} to your store yourself`,
      body: `It could not be created in ${push.platform === "SHOPIFY" ? "Shopify" : "WooCommerce"}: ${reason}.`,
      metadata: { orderId: push.orderId },
    },
  });
}

export async function pushOrder(pushId: string): Promise<void> {
  // Claim it so a webhook-time push and the cron cannot both create the order.
  const claim = await prisma.storeOrderPush.updateMany({
    where: { id: pushId, status: "PENDING", nextAttemptAt: { lte: new Date() } },
    data: { nextAttemptAt: new Date(Date.now() + 10 * 60_000), attempts: { increment: 1 } },
  });
  if (!claim.count) return;
  const push = await prisma.storeOrderPush.findUniqueOrThrow({ where: { id: pushId } });
  try {
    const order = await prisma.order.findUnique({ where: { id: push.orderId }, select: { status: true } });
    if (!order || order.status === "CANCELLED") {
      await prisma.storeOrderPush.update({ where: { id: pushId }, data: { status: "CANCELLED" } });
      return;
    }
    const payload = await buildOrder(push.orderId, push.platform);
    const externalOrderId = await adapterFor(push.platform).createOrder(push.sellerId, payload);
    await prisma.storeOrderPush.update({ where: { id: pushId }, data: { status: "PUSHED", externalOrderId, error: null } });
  } catch (e: any) {
    console.warn(`[StoreSync] order push ${pushId} failed: ${e?.message}`);
    if (e instanceof NeedsAttention || push.attempts >= MAX_ATTEMPTS) await attention(push, e?.message || "unknown error");
    else await prisma.storeOrderPush.update({ where: { id: pushId }, data: { error: String(e?.message).slice(0, 300) } });
  }
}

/** A cancelled Cikka order is cancelled in the store too. */
export async function cancelStoreOrder(orderNumber: string): Promise<void> {
  const order = await prisma.order.findUnique({ where: { orderNumber }, select: { id: true } });
  if (!order) return;
  for (const push of await prisma.storeOrderPush.findMany({ where: { orderId: order.id, status: { not: "CANCELLED" } } })) {
    try {
      if (push.externalOrderId) await adapterFor(push.platform).cancelOrder(push.sellerId, push.externalOrderId);
      await prisma.storeOrderPush.update({ where: { id: push.id }, data: { status: "CANCELLED" } });
    } catch (e: any) {
      console.warn(`[StoreSync] could not cancel store order for ${orderNumber}: ${e?.message}`);
      await prisma.notification.create({
        data: {
          sellerId: push.sellerId,
          type: "ORDER",
          title: `Cancel order ${orderNumber} in your store`,
          body: "The Cikka order was cancelled but your store could not be updated.",
          metadata: { orderId: order.id },
        },
      });
    }
  }
}

export async function retryStorePushes(): Promise<void> {
  const due = await prisma.storeOrderPush.findMany({
    where: { status: "PENDING", nextAttemptAt: { lte: new Date() } },
    select: { id: true },
    take: 50,
  });
  for (const p of due) await pushOrder(p.id);
}
