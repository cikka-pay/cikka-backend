import { Request, Response } from "express";
import { prisma } from "../config/prisma";
import { config } from "../config/env";
import { asyncHandler } from "../utils/asyncHandler";
import {
  ShopifyError, applyImportDefaults, importGaps, sellerImportCategories, buildInstallUrl, completeInstall, getConnection, loadStoreRows, shopifyConfigured, verifyWebhookHmac,
} from "../services/shopify.service";
import { commitRows, publicRow, validateRows } from "../services/productBulkImport.service";
import { scheduleImageRehost } from "../services/imageRehost.service";
import { syncOneProduct, syncStore } from "../services/storeSync.service";
import { registerShopifyWebhooks, shopifyProductIdForWebhook } from "../services/shopifyStore.adapter";

async function loadSellerContext(req: Request, res: Response) {
  const sellerId = req.seller?.id;
  if (!sellerId) { res.status(401).json({ error: "Seller authentication required" }); return null; }
  const seller = await prisma.seller.findUnique({ where: { id: sellerId }, include: { onboarding: true } });
  if (!seller) { res.status(404).json({ error: "Seller not found" }); return null; }
  if (seller.isSuspended) { res.status(403).json({ error: "Your seller account is suspended. You can't add or update products." }); return null; }
  if (seller.onboardingStatus !== "VERIFIED") { res.status(403).json({ error: "Complete KYB verification before adding products." }); return null; }
  return { sellerId, brandName: seller.businessName || seller.onboarding?.businessName || null, categories: sellerImportCategories(seller.onboarding) };
}

/** A seller with a single category is never asked for it. */
const importInput = (body: any, categories: string[]) => (categories.length === 1 ? { ...body, defaultCategory: categories[0] } : body ?? {});

const fail = (res: Response, e: unknown) => {
  if (e instanceof ShopifyError) { res.status(e.status).json({ error: e.message }); return true; }
  return false;
};

export const shopifyStatus = asyncHandler(async (req: Request, res: Response) => {
  const conn = await getConnection(req.seller!.id);
  res.json({ available: shopifyConfigured(), connected: !!conn, shop: conn?.shop ?? null, lastSyncAt: conn?.lastSyncAt ?? null });
});

export const shopifyConnect = asyncHandler(async (req: Request, res: Response) => {
  try { res.json({ url: buildInstallUrl(req.seller!.id, String(req.body?.shop || "")) }); }
  catch (e) { if (!fail(res, e)) throw e; }
});

export const shopifyDisconnect = asyncHandler(async (req: Request, res: Response) => {
  await prisma.shopifyConnection.deleteMany({ where: { sellerId: req.seller!.id } });
  await prisma.storeProductLink.deleteMany({ where: { sellerId: req.seller!.id, platform: "SHOPIFY" } });
  res.json({ ok: true });
});

/** Shopify redirects the seller's browser here after they approve the app. Public; everything is verified. */
export const shopifyCallback = asyncHandler(async (req: Request, res: Response) => {
  const back = (q: string) => res.redirect(`${config.sellerPortalUrl}/products?${q}`);
  try {
    const { sellerId } = await completeInstall(req.query as Record<string, any>);
    await registerShopifyWebhooks(sellerId).catch((e) => console.warn(`[Shopify] webhook setup failed: ${e?.message}`));
    back("shopify=connected");
  } catch (e) {
    console.warn(`[Shopify] install failed: ${(e as Error).message}`);
    back(`shopify=error&message=${encodeURIComponent(e instanceof ShopifyError ? e.message : "Could not connect your store")}`);
  }
});

export const shopifySync = asyncHandler(async (req: Request, res: Response) => {
  const ctx = await loadSellerContext(req, res);
  if (!ctx) return;
  try {
    // Also (re)registers webhooks for stores connected before live sync existed.
    await registerShopifyWebhooks(ctx.sellerId).catch((e) => console.warn(`[Shopify] webhook setup failed: ${e?.message}`));
    const result = await syncStore(ctx.sellerId, "SHOPIFY");
    await prisma.shopifyConnection.updateMany({ where: { sellerId: ctx.sellerId }, data: { lastSyncAt: new Date() } });
    res.json(result);
  } catch (e) { if (!fail(res, e)) throw e; }
});

/** Read the store and show what an import would do (nothing is saved). */
export const shopifyPreview = asyncHandler(async (req: Request, res: Response) => {
  const ctx = await loadSellerContext(req, res);
  if (!ctx) return;
  try {
    const { shop, rows } = await loadStoreRows(ctx.sellerId);
    const gaps = importGaps(rows);
    const v = await validateRows(prisma as any, ctx, "shopify-api", applyImportDefaults(rows, importInput(req.body, ctx.categories)));
    res.json({ shop, categories: ctx.categories, format: v.format, totalRows: v.totalRows, validRows: v.validRows, errorRows: v.errorRows, createCount: v.createCount, updateCount: v.updateCount, rows: v.rows.map((r) => ({ ...publicRow(r), needs: gaps.get(publicRow(r).row) })) });
  } catch (e) { if (!fail(res, e)) throw e; }
});

export const shopifyImport = asyncHandler(async (req: Request, res: Response) => {
  const ctx = await loadSellerContext(req, res);
  if (!ctx) return;
  const skipInvalid = req.body?.skipInvalid !== false;
  try {
    // Always re-read and re-validate on the server; never trust an earlier preview.
    const { rows } = await loadStoreRows(ctx.sellerId);
    const v = await validateRows(prisma as any, ctx, "shopify-api", applyImportDefaults(rows, importInput(req.body, ctx.categories)));
    if (v.errorRows > 0 && !skipInvalid) {
      res.status(400).json({ error: `${v.errorRows} product(s) have errors. Fix them or import valid products only.`, errorRows: v.errorRows, rows: v.rows.map(publicRow) });
      return;
    }
    const summary = await commitRows(prisma as any, ctx.sellerId, v.rows);
    scheduleImageRehost(summary.rows.filter((r) => r.id && (r.result === "created" || r.result === "updated")).map((r) => r.id!));
    await prisma.shopifyConnection.updateMany({ where: { sellerId: ctx.sellerId }, data: { lastSyncAt: new Date() } });
    // Link the imported products so later store changes reach them.
    await syncStore(ctx.sellerId, "SHOPIFY").catch((e) => console.warn(`[Shopify] linking after import failed: ${e?.message}`));
    res.json({ format: v.format, totalRows: v.totalRows, ...summary });
  } catch (e) { if (!fail(res, e)) throw e; }
});

/**
 * Shopify webhooks (HMAC-verified): app/uninstalled removes the stored token; the three mandatory privacy
 * topics are acknowledged (Cikka stores no Shopify customer data; shop/redact also removes the connection).
 */
export const shopifyWebhook = asyncHandler(async (req: Request, res: Response) => {
  if (!verifyWebhookHmac((req as any).rawBody, req.header("x-shopify-hmac-sha256"))) { res.status(401).end(); return; }
  const topic = String(req.header("x-shopify-topic") || "");
  const shop = String(req.header("x-shopify-shop-domain") || "").toLowerCase();
  if ((topic === "app/uninstalled" || topic === "shop/redact") && shop) {
    await prisma.shopifyConnection.deleteMany({ where: { shop } });
  } else if (shop && (topic === "products/update" || topic === "inventory_levels/update")) {
    const conn = await prisma.shopifyConnection.findUnique({ where: { shop } });
    if (conn) {
      try {
        const id = await shopifyProductIdForWebhook(conn.sellerId, topic, req.body);
        if (id) await syncOneProduct(conn.sellerId, "SHOPIFY", id);
      } catch (e) { console.warn(`[Shopify] ${topic} sync failed for ${shop}: ${(e as Error).message}`); }
    }
  }
  res.status(200).json({ ok: true });
});
