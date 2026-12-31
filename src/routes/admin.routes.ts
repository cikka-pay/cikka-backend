import { Router } from "express";
import * as adminAuth from "../controllers/admin-auth.controller";
import * as adminOnboarding from "../controllers/admin-onboarding.controller";
import * as adminCommissionAgreement from "../controllers/admin-commission-agreement.controller";
import { staffLoginIpLimit, staffLoginIdentLimit } from "../middleware/apiLimits";
import { requireAdminAuth, requireBackOfficeAdmin, requireSellerAdmin, requireSuperAdmin } from "../middleware/auth.middleware";
import adminNotificationsRoutes from "./adminNotifications.routes";

const router = Router();

// Auth Routes
router.post("/auth/login", staffLoginIpLimit, staffLoginIdentLimit, adminAuth.adminLogin);
router.post("/auth/verify-access-code", staffLoginIpLimit, adminAuth.verifyAccessCode);

// Everything below requires an admin token from one of the routes above.
router.use(requireAdminAuth);

router.get("/auth/me", adminAuth.getAdminProfile);

// Everything below is back-office only: customer-support roles (SUPPORT_*) stop here.
router.use(requireBackOfficeAdmin);

// Notification Management Dashboard (cikka-notification)
router.use("/notifications", adminNotificationsRoutes);

// Cikka Mall Branding Dashboard (cikka-mall-branding)
import adminMallRoutes from "./adminMall.routes";
router.use("/mall", adminMallRoutes);

// BBPS Fetches:Payments (5:1) monitor — rolling 30 days.
router.get("/bbps/ratio", requireSuperAdmin, async (_req, res, next) => {
  try {
    const { computeBbpsRatio } = await import("../services/cardBillCache.service");
    res.json({ success: true, ...(await computeBbpsRatio()) });
  } catch (e) {
    next(e);
  }
});

// Seller Verification & Onboarding Feed Routes
router.get("/onboarding/applications", adminOnboarding.getApplications);
router.get("/onboarding/applications/:sellerId", adminOnboarding.getApplicationById);
router.patch("/onboarding/applications/:sellerId/status", adminOnboarding.updateApplicationStatus);
router.patch("/onboarding/applications/:sellerId/verify-pan", adminOnboarding.verifyPanManually);
router.post("/onboarding/applications/:sellerId/notify-missing-doc", adminOnboarding.notifyMissingDocument);
router.delete("/onboarding/applications/:sellerId", requireSellerAdmin, adminOnboarding.deleteApplication);
router.delete("/sellers/:sellerId", requireSellerAdmin, adminOnboarding.deleteApplication);
router.post("/sellers/:sellerId/deactivate", requireSellerAdmin, adminOnboarding.deactivateSeller);
router.delete("/products/:id", requireSellerAdmin, adminOnboarding.deleteProduct);

// Approved Sellers
router.get("/sellers/approved", adminOnboarding.getApprovedSellers);

// Company Commission Structure Routes (seller-admin panel + super admin)
router.get("/sellers/:sellerId/commission", requireSellerAdmin, adminCommissionAgreement.getSellerCommissionConfig);
router.put("/sellers/:sellerId/commission", requireSellerAdmin, adminCommissionAgreement.updateSellerCommissionConfig);

// Customized Merchant Agreement Routes (seller-admin panel + super admin)
router.get("/sellers/:sellerId/agreement", requireSellerAdmin, adminCommissionAgreement.getSellerAgreementConfig);
router.put("/sellers/:sellerId/agreement", requireSellerAdmin, adminCommissionAgreement.updateSellerAgreementConfig);

// Approved Sellers & Product Approvals
router.get("/sellers/:id/products", adminOnboarding.getSellerProducts);
router.get("/products/approval-queue", adminOnboarding.getProductApprovalQueue);
router.patch("/products/:id/approval", adminOnboarding.updateProductApproval);
router.patch("/products/:id/price-approval", adminOnboarding.updateProductPriceApproval);

// Hubble Money Rewards Net for Website Admin (SUPER_ADMIN only)
router.get("/hubble", requireSuperAdmin, async (_req, res) => {
  try {
    const { HubbleRestClient } = await import("../services/hubble-rest.service");
    const summary = await HubbleRestClient.getHubbleAdminSummary();
    res.json(summary);
  } catch (error: any) {
    res.status(500).json({
      success: false,
      error: error.message || "Failed to fetch Hubble rewards",
    });
  }
});

// Resend Email Operations & Live Delivery Hub
import * as adminResend from "../controllers/admin-resend.controller";
router.get("/resend/overview", adminResend.getResendOverview);
router.post("/resend/test", adminResend.sendTestEmail);
router.get("/resend/preview/:templateId", adminResend.getTemplatePreviewHandler);

// User Notification Drops & Deal Campaigns
import { adminBroadcastDropHandler, adminBroadcastEventHandler, broadcastUserNotificationHandler } from "../controllers/user-notification.controller";
router.post("/user-notifications/broadcast", broadcastUserNotificationHandler);
router.post("/user-notifications/drop", adminBroadcastDropHandler);
router.post("/user-notifications/event", adminBroadcastEventHandler);

// Reward Control Plane — Founder Note dashboard (SUPER_ADMIN only)
import * as rewardsCfg from "../controllers/admin-rewards-config.controller";
router.get("/rewards/config/live", requireSuperAdmin, rewardsCfg.getLive);
router.get("/rewards/config/versions", requireSuperAdmin, rewardsCfg.listVersions);
router.get("/rewards/config/versions/:id", requireSuperAdmin, rewardsCfg.getVersion);
router.post("/rewards/config/drafts", requireSuperAdmin, rewardsCfg.createDraft);
router.put("/rewards/config/drafts/:id", requireSuperAdmin, rewardsCfg.updateDraft);
router.delete("/rewards/config/drafts/:id", requireSuperAdmin, rewardsCfg.discardDraft);
router.post("/rewards/config/versions/:id/publish", requireSuperAdmin, rewardsCfg.publishVersion);
router.post("/rewards/config/versions/:id/rollback", requireSuperAdmin, rewardsCfg.rollbackVersion);
router.post("/rewards/config/kill-switch", requireSuperAdmin, rewardsCfg.setKillSwitch);
router.post("/rewards/config/simulate", requireSuperAdmin, rewardsCfg.simulate);
router.post("/rewards/calculate", requireSuperAdmin, rewardsCfg.calculate);
router.get("/rewards/audit", rewardsCfg.listAudit);
router.get("/rewards/sellers", rewardsCfg.listSellers);
router.put("/rewards/sellers/:id/special", rewardsCfg.setSpecialSeller);
router.get("/rewards/analytics", rewardsCfg.analytics);

// C-Cart per-redemption cost ledger report
import { ccartCostReport } from "../controllers/admin-ccart-cost.controller";
router.get("/ccart/cost-report", ccartCostReport);

// Shipway logistics stats (real DB aggregates)
import { logisticsStats } from "../controllers/admin-logistics.controller";
router.get("/logistics/stats", logisticsStats);

export default router;
