import "dotenv/config";
import app from "./app";
import { config } from "./config/env";
import { initOrderSLACron } from "./cron/order-sla.cron";
import { initReturnSellerSlaCron } from "./cron/return-seller-sla.cron";
import { initReferralCron } from "./cron/referral.cron";
import { initPaymentHardeningCron } from "./cron/paymentHardening.cron";
import { initCcartPayoutCron } from "./cron/ccart-payout.cron";
import { initTokenizeRefundCron } from "./cron/tokenize-refund.cron";
import { initNotificationCron } from "./cron/notification.cron";
import { initBbpsRatioCron } from "./cron/bbpsRatio.cron";
import { initSettlementCron } from "./cron/settlement.cron";
import { initNotificationCampaignCron } from "./cron/notification-campaign.cron";
import { startJobs, stopJobs } from "./jobs";
import { HubbleRestClient } from "./services/hubble-rest.service";
import { RewardsConfigService } from "./services/rewardsConfig.service";

const port = parseInt(process.env.PORT as string, 10) || 4000;

// Server instance
const server = app.listen(port, "0.0.0.0", () => {
  console.log(`\n==================================================`);
  console.log(`🚀 Cikka Backend API listening on port ${port}`);
  console.log(`   Local URL:    http://localhost:${port}`);
  console.log(`   Network URL:  http://192.168.31.141:${port}`);
  console.log(`   Health Check: http://localhost:${port}/health`);
  console.log(
    `   Shipway Mode: ${config.shipwayMockMode ? "MOCK" : "LIVE"} (creds=${config.shipwayUsername && config.shipwayLicenseKey ? "configured" : "MISSING"
    })`
  );
  console.log(`==================================================`);
  console.log(`ℹ️  Backend is ready and waiting for frontend requests.`);
  console.log(`📱 To start the mobile app, open another terminal and run:\n   npm start\n`);

  // Start background cron jobs
  initSettlementCron();
  initCcartPayoutCron();
  initTokenizeRefundCron();
  initReturnSellerSlaCron();
  initOrderSLACron();
  initReferralCron();
  initNotificationCampaignCron();
  initPaymentHardeningCron();
  initBbpsRatioCron();
  initNotificationCron();

  // Start async job queue + workers (pg-boss)
  RewardsConfigService.init().catch((err) => console.error("❌ [rewards-config] init failed:", err));
  startJobs().catch((err) => console.error("❌ [jobs] failed to start:", err));

  // Pre-warm live Hubble catalog cache so frontend coupon requests return in <20ms
  HubbleRestClient.getBrands({ limit: 1000 })
    .then((r) => console.log(`🎁 [Hubble] Pre-warmed ${r.data.length} coupons (${r.source})`))
    .catch(() => {});
});

// Graceful shutdown: let in-flight jobs finish before exit (Railway sends SIGTERM on redeploy)
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    console.log(`\n${signal} received — shutting down...`);
    server.close();
    stopJobs()
      .catch((err) => console.error("[jobs] stop error:", err))
      .finally(() => process.exit(0));
  });
}


server.on("error", (err: any) => {
  if (err.code === "EADDRINUSE") {
    console.error(`\n❌ Error: Port ${port} is already in use by another process.`);
    console.error(`👉 To free the port on Windows, run:\n   Stop-Process -Id (Get-NetTCPConnection -LocalPort ${port}).OwningProcess -Force\n`);
    process.exit(1);
  } else {
    throw err;
  }
});
