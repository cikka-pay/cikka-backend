import { Router } from "express";
import { requireRole, requireSellerAuth } from "../middleware/auth.middleware";
import { createRateLimiter } from "../middleware/rateLimit.middleware";
import {
  shopifyCallback, shopifyConnect, shopifyDisconnect, shopifyImport, shopifyPreview, shopifyStatus, shopifySync, shopifyWebhook,
} from "../controllers/shopify.controller";
import { shopifySyncStatus } from "../controllers/storeSync.controller";

const router = Router();

// Public (called by Shopify; each one verifies Shopify's signature itself).
router.get("/callback", shopifyCallback);
router.post("/webhooks", shopifyWebhook);

// Seller dashboard.
const seller = [requireSellerAuth, requireRole(["ADMIN", "EXECUTIVE"])];
const heavy = createRateLimiter({ windowMs: 10 * 60_000, max: 12, key: (req) => (req.seller?.id ? `shopify:${req.seller.id}` : null), body: { error: "Too many Shopify requests. Please try again in a few minutes." } });
router.get("/status", ...seller, shopifyStatus);
router.post("/connect", ...seller, heavy, shopifyConnect);
router.delete("/connection", ...seller, shopifyDisconnect);
router.post("/preview", ...seller, heavy, shopifyPreview);
router.post("/import", ...seller, heavy, shopifyImport);
router.get("/sync-status", ...seller, shopifySyncStatus);
router.post("/sync", ...seller, heavy, shopifySync);

export default router;
