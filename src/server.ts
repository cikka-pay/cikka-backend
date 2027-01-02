import "dotenv/config";
import "./config/bootCheck";
import app from "./app";
import { config } from "./config/env";
import { initOrderSLACron } from "./cron/order-sla.cron";
import { initReturnSellerSlaCron } from "./cron/return-seller-sla.cron";
import { initReferralCron } from "./cron/referral.cron";
import { initPaymentHardeningCron } from "./cron/paymentHardening.cron";
import { initCcartPayoutCron } from "./cron/ccart-payout.cron";
import { initShipwayPollCron } from "./cron/shipway-poll.cron";
import { initImageRehostCron } from "./cron/image-rehost.cron";
import { initTokenizeRefundCron } from "./cron/tokenize-refund.cron";
import { initPaymentReconcileCron } from "./cron/payment-reconcile.cron";
import { initNotificationCron } from "./cron/notification.cron";
import { initBbpsRatioCron, initAutoBillFetchCron } from "./cron/bbpsRatio.cron";
import { initSettlementCron } from "./cron/settlement.cron";
import { initNotificationCampaignCron } from "./cron/notification-campaign.cron";
import { installCronLeaderLock } from "./cron/leaderLock";
import { initAccountDeletionCron } from "./cron/account-deletion.cron";
import { initStoreSyncCron } from "./cron/store-sync.cron";
import { prisma } from "./config/prisma";
import { startJobs, stopJobs } from "./jobs";
import { HubbleRestClient } from "./services/hubble-rest.service";
import { RewardsConfigService } from "./services/rewardsConfig.service";

const port = parseInt(process.env.PORT as string, 10) || 4000;

// Server instance
const server = app.listen(port, "0.0.0.0", () => {
  console.log(`\n==================================================`);
  console.log(`🚀 Cikka Backend API listening on port ${port}`);
  console.log(`   Local URL:    http://localhost:${port}`);
  console.log(`   Health Check: http://localhost:${port}/health`);
  console.log(
    `   Shipway Mode: ${config.shipwayMockMode ? "MOCK" : "LIVE"} (creds=${config.shipwayUsername && config.shipwayLicenseKey ? "configured" : "MISSING"
    })`
  );
  console.log(`==================================================`);
  console.log(`ℹ️  Backend is ready and waiting for frontend requests.`);
  console.log(`📱 To start the mobile app, open another terminal and run:\n   npm start\n`);

  // Background cron jobs (settlement, payouts, SLA, referral, notifications, account deletion...).
  // They have no cross-instance lock, so with more than one replica set RUN_CRONS=false on all but one,
  // otherwise every job runs once per replica. Default (unset) = run, i.e. unchanged single-instance behaviour.
  if (process.env.RUN_CRONS === "false") {
    console.log("⏸️  RUN_CRONS=false — cron jobs are disabled on this instance");
  } else {
    // Only one replica runs each job per tick (lock row in the database).
    installCronLeaderLock();
    initSettlementCron();
    initCcartPayoutCron();
    initShipwayPollCron();
    initImageRehostCron();
    initTokenizeRefundCron();
    initPaymentReconcileCron();
    initReturnSellerSlaCron();
    initOrderSLACron();
    initReferralCron();
    initNotificationCampaignCron();
    initPaymentHardeningCron();
    initBbpsRatioCron();
    initAutoBillFetchCron();
    initNotificationCron();
    initStoreSyncCron();
    initAccountDeletionCron();
  }

  // Start async job queue + workers (pg-boss)
  RewardsConfigService.init().catch((err) => console.error("❌ [rewards-config] init failed:", err));
  startJobs().catch((err) => console.error("❌ [jobs] failed to start:", err));

  // Pre-warm live Hubble catalog cache so frontend coupon requests return in <20ms
  HubbleRestClient.getBrands({ limit: 1000 })
    .then((r) => console.log(`🎁 [Hubble] Pre-warmed ${r.data.length} coupons (${r.source})`))
    .catch(() => {});
});

// Request timeouts: slow clients cannot hold sockets open (Cloud Run closes idle keep-alive at 10 min; stay above the LB).
server.requestTimeout = 120_000;
server.headersTimeout = 65_000;
server.keepAliveTimeout = 65_000;

// Graceful shutdown (Cloud Run / Railway send SIGTERM on redeploy): stop accepting traffic, let in-flight
// requests and jobs finish, close the DB pool, and force-exit if that takes too long.
let shuttingDown = false;
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n${signal} received — shutting down...`);
    const force = setTimeout(() => {
      console.error("[shutdown] timed out, forcing exit");
      process.exit(1);
    }, 25_000);
    force.unref();
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    (server as any).closeIdleConnections?.();
    Promise.allSettled([closed, stopJobs()])
      .then(() => prisma.$disconnect())
      .catch((err) => console.error("[shutdown] error:", err))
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

// Keep one bad request / dropped DB connection from taking the whole API down.
process.on("unhandledRejection", (reason) => {
  console.error("[process] unhandledRejection:", reason);
});
process.on("uncaughtException", (err) => {
  console.error("[process] uncaughtException:", err);
  // State may be corrupt after a sync throw: finish in-flight work, then exit so the host restarts us.
  server.close(() => process.exit(1));
  setTimeout(() => process.exit(1), 10000).unref();
});
