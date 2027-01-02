import { Router } from "express";
import { requireRole, requireSellerAuth } from "../middleware/auth.middleware";
import { createRateLimiter } from "../middleware/rateLimit.middleware";
import { wooConnect, wooDisconnect, wooImport, wooStatus, wooSync, wooWebhook } from "../controllers/storeSync.controller";

const router = Router();

router.post("/webhooks/:id", wooWebhook);

const seller = [requireSellerAuth, requireRole(["ADMIN", "EXECUTIVE"])];
const heavy = createRateLimiter({ windowMs: 10 * 60_000, max: 12, key: (req) => (req.seller?.id ? `woo:${req.seller.id}` : null), body: { error: "Too many WooCommerce requests. Please try again in a few minutes." } });
router.get("/status", ...seller, wooStatus);
router.post("/connect", ...seller, heavy, wooConnect);
router.delete("/connection", ...seller, wooDisconnect);
router.post("/sync", ...seller, heavy, wooSync);
router.post("/import", ...seller, heavy, wooImport);

export default router;
