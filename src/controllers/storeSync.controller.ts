import { Request, Response } from "express";
import { prisma } from "../config/prisma";
import { asyncHandler } from "../utils/asyncHandler";
import { shopifyConfig } from "../services/shopify.service";
import { applyImportDefaults, sellerImportCategories } from "../services/shopify.service";
import { commitRows, publicRow, validateRows } from "../services/productBulkImport.service";
import { scheduleImageRehost } from "../services/imageRehost.service";
import { syncOneProduct, syncStore } from "../services/storeSync.service";
import { connectWoo, getWooConnection, verifyWooSignature, wooAdapter, WooError } from "../services/woocommerce.service";
import "../services/shopifyStore.adapter";

const fail = (res: Response, e: unknown) => {
  if (e instanceof WooError) { res.status(e.status).json({ error: e.message }); return; }
  throw e;
};

const summary = async (sellerId: string, platform: string) => ({
  linkedProducts: await prisma.storeProductLink.count({ where: { sellerId, platform } }),
  ordersNeedingAttention: await prisma.storeOrderPush.count({ where: { sellerId, platform, status: "NEEDS_ATTENTION" } }),
});

export const shopifySyncStatus = asyncHandler(async (req: Request, res: Response) => {
  const sellerId = req.seller!.id;
  const conn = await prisma.shopifyConnection.findUnique({ where: { sellerId } });
  res.json({ connected: !!conn, canPushOrders: !!conn?.scope.split(",").includes("write_orders"), ...(await summary(sellerId, "SHOPIFY")) });
});

export const wooStatus = asyncHandler(async (req: Request, res: Response) => {
  const sellerId = req.seller!.id;
  const conn = await getWooConnection(sellerId);
  res.json({ connected: !!conn, siteUrl: conn?.siteUrl ?? null, lastSyncAt: conn?.lastSyncAt ?? null, ...(await summary(sellerId, "WOOCOMMERCE")) });
});

export const wooConnect = asyncHandler(async (req: Request, res: Response) => {
  try { res.json(await connectWoo(req.seller!.id, req.body || {}, shopifyConfig().appUrl)); }
  catch (e) { fail(res, e); }
});

export const wooDisconnect = asyncHandler(async (req: Request, res: Response) => {
  const sellerId = req.seller!.id;
  await prisma.wooConnection.deleteMany({ where: { sellerId } });
  await prisma.storeProductLink.deleteMany({ where: { sellerId, platform: "WOOCOMMERCE" } });
  res.json({ ok: true });
});

export const wooSync = asyncHandler(async (req: Request, res: Response) => {
  try {
    const result = await syncStore(req.seller!.id, "WOOCOMMERCE");
    await prisma.wooConnection.updateMany({ where: { sellerId: req.seller!.id }, data: { lastSyncAt: new Date() } });
    res.json(result);
  } catch (e) { fail(res, e); }
});

/** One-click import: same validation, approval and photo-copy rules as the CSV and Shopify imports. */
export const wooImport = asyncHandler(async (req: Request, res: Response) => {
  const sellerId = req.seller!.id;
  const seller = await prisma.seller.findUnique({ where: { id: sellerId }, include: { onboarding: true } });
  if (!seller || seller.isSuspended || seller.onboardingStatus !== "VERIFIED") {
    res.status(403).json({ error: "Complete KYB verification before adding products." });
    return;
  }
  const categories = sellerImportCategories(seller.onboarding);
  const input = categories.length === 1 ? { ...req.body, defaultCategory: categories[0] } : req.body ?? {};
  try {
    const rows = (await wooAdapter.fetchProducts(sellerId)).map((p, i) => ({ ...p.row, rowNumber: i + 2 }));
    if (!rows.length) { res.status(404).json({ error: "No published products were found in this store" }); return; }
    const ctx = { sellerId, brandName: seller.businessName || null };
    const validated = await validateRows(prisma as any, ctx, "woocommerce", applyImportDefaults(rows, input));
    // Products already on Cikka are kept up to date by sync, so import only adds new ones.
    const fresh = validated.rows.filter((r) => r.action !== "update");
    const result = await commitRows(prisma as any, sellerId, fresh);
    scheduleImageRehost(result.rows.filter((r) => r.id && r.result === "created").map((r) => r.id!));
    await syncStore(sellerId, "WOOCOMMERCE");
    await prisma.wooConnection.updateMany({ where: { sellerId }, data: { lastSyncAt: new Date() } });
    res.json({ created: result.created, failed: fresh.filter((r) => r.action === "error").map(publicRow), categories });
  } catch (e) { fail(res, e); }
});

/** Public: verified with the per-store secret. */
export const wooWebhook = asyncHandler(async (req: Request, res: Response) => {
  const topic = req.header("x-wc-webhook-topic");
  // WooCommerce pings the URL (form data, no topic) when a webhook is created.
  if (!topic) { res.status(200).end(); return; }
  const conn = await prisma.wooConnection.findUnique({ where: { id: req.params.id } });
  if (!conn || !verifyWooSignature((req as any).rawBody, req.header("x-wc-webhook-signature"), conn.webhookSecret)) {
    res.status(401).end();
    return;
  }
  if (req.body?.id) {
    await syncOneProduct(conn.sellerId, "WOOCOMMERCE", String(req.body.parent_id || req.body.id))
      .catch((e) => console.warn(`[WooCommerce] webhook sync failed: ${e?.message}`));
  }
  res.status(200).json({ ok: true });
});
