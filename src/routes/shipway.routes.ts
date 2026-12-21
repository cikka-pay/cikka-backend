import { Router } from "express";
import {
  dispatchOrder,
  bookReversePickup,
  resolveNdr,
  getShipwayDashboardStats,
  getShippingLabel,
  printShippingLabel,
  pushOrder,
  getShipmentDetails,
  addWebhooks,
  deleteWebhooks,
  handleWebhook,
  getCarrierRates,
  getCarriers,
  checkPincodeServiceable,
  getOptimalCarrier,
} from "../controllers/shipway.controller";
import crypto from "crypto";
import type { Request, Response, NextFunction } from "express";
import { requireBackOfficeAdmin, requireAnyAuth, requireSellerAuth } from "../middleware/auth.middleware";

const router = Router();

/**
 * Shipway webhook auth: shared secret configured on the webhook URL
 * (…/shipway/webhook?token=XXX) or sent as the x-shipway-token header.
 * Rejects everything when SHIPWAY_WEBHOOK_TOKEN is not configured.
 */
function requireShipwayWebhookToken(req: Request, res: Response, next: NextFunction): void {
  const expected = process.env.SHIPWAY_WEBHOOK_TOKEN || "";
  const got = String((req.headers["x-shipway-token"] as string) || (req.query.token as string) || "");
  if (!expected) {
    res.status(503).json({ success: false, error: "Webhook not configured" });
    return;
  }
  const a = crypto.createHash("sha256").update(got).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  if (!got || !crypto.timingSafeEqual(a, b)) {
    res.status(401).json({ success: false, error: "Unauthorized" });
    return;
  }
  next();
}

// Seller Operations Endpoints (seller JWT)
router.post("/dispatch-order", requireSellerAuth, dispatchOrder);
router.post("/reverse-pickup", requireSellerAuth, bookReversePickup);
router.post("/ndr-action", requireSellerAuth, resolveNdr);
router.get("/dashboard-stats", requireSellerAuth, getShipwayDashboardStats);
router.get("/label/:id/print", requireSellerAuth, printShippingLabel);
router.get("/label/:id", requireSellerAuth, getShippingLabel);

// Push Order Data to Shipway (seller JWT)
router.post("/push-order", requireSellerAuth, pushOrder);
router.post("/pushOrderData", requireSellerAuth, pushOrder);

// Get Order Shipment Tracking Details (Forward and Reverse)
router.get("/tracking/:orderId", requireAnyAuth, getShipmentDetails);
router.get("/tracking", requireAnyAuth, getShipmentDetails);
router.post("/tracking", requireAnyAuth, getShipmentDetails);
router.post("/getOrderShipmentDetails", requireAnyAuth, getShipmentDetails);

// Rate Comparison & Carrier Selection APIs
router.get("/rates", requireAnyAuth, getCarrierRates);
router.get("/getshipwaycarrierrates", requireAnyAuth, getCarrierRates);
router.get("/carriers", requireAnyAuth, getCarriers);
router.get("/getcarrier", requireAnyAuth, getCarriers);
router.get("/pincode-serviceable", requireAnyAuth, checkPincodeServiceable);
router.get("/pincodeserviceable", requireAnyAuth, checkPincodeServiceable);
router.get("/optimal-carrier", requireAnyAuth, getOptimalCarrier);

// Webhook Configuration
router.post("/webhooks/add", requireBackOfficeAdmin, addWebhooks);
router.post("/addwebhooks", requireBackOfficeAdmin, addWebhooks);
router.post("/webhooks/delete", requireBackOfficeAdmin, deleteWebhooks);
router.post("/delete_webhooks", requireBackOfficeAdmin, deleteWebhooks);

// Webhook Receiver Callback (Shipway engine) — shared-token authenticated
router.post("/webhook", requireShipwayWebhookToken, handleWebhook);

export default router;
