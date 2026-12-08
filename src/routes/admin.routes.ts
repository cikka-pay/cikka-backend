import { Router } from "express";
import * as adminAuth from "../controllers/admin-auth.controller";
import * as adminOnboarding from "../controllers/admin-onboarding.controller";
import * as adminCommissionAgreement from "../controllers/admin-commission-agreement.controller";
import { requireAdminAuth } from "../middleware/auth.middleware";

const router = Router();

// Auth Routes
router.post("/auth/login", adminAuth.adminLogin);
router.post("/auth/verify-access-code", adminAuth.verifyAccessCode);

// Everything below requires an admin token from one of the routes above.
router.use(requireAdminAuth);

router.get("/auth/me", adminAuth.getAdminProfile);

// Seller Verification & Onboarding Feed Routes
router.get("/onboarding/applications", adminOnboarding.getApplications);
router.get("/onboarding/applications/:sellerId", adminOnboarding.getApplicationById);
router.patch("/onboarding/applications/:sellerId/status", adminOnboarding.updateApplicationStatus);
router.patch("/onboarding/applications/:sellerId/verify-pan", adminOnboarding.verifyPanManually);
router.post("/onboarding/applications/:sellerId/notify-missing-doc", adminOnboarding.notifyMissingDocument);
router.delete("/onboarding/applications/:sellerId", adminOnboarding.deleteApplication);
router.delete("/sellers/:sellerId", adminOnboarding.deleteApplication);

// Approved Sellers
router.get("/sellers/approved", adminOnboarding.getApprovedSellers);

// Company Commission Structure Routes
router.get("/sellers/:sellerId/commission", adminCommissionAgreement.getSellerCommissionConfig);
router.put("/sellers/:sellerId/commission", adminCommissionAgreement.updateSellerCommissionConfig);

// Customized Merchant Agreement Routes
router.get("/sellers/:sellerId/agreement", adminCommissionAgreement.getSellerAgreementConfig);
router.put("/sellers/:sellerId/agreement", adminCommissionAgreement.updateSellerAgreementConfig);

// Approved Sellers & Product Approvals
router.get("/sellers/:id/products", adminOnboarding.getSellerProducts);
router.patch("/products/:id/approval", adminOnboarding.updateProductApproval);
router.patch("/products/:id/price-approval", adminOnboarding.updateProductPriceApproval);

// Hubble Money Rewards Net for Website Admin
router.get("/hubble", async (_req, res) => {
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
import { broadcastUserNotificationHandler } from "../controllers/user-notification.controller";
router.post("/user-notifications/broadcast", broadcastUserNotificationHandler);

export default router;
