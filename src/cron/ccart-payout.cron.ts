import cron from "node-cron";
import { retryPendingCcartPayouts } from "../services/ccartPayout.service";

/** Every 10 minutes: retry PENDING_TRANSFER / FAILED C-Cart seller payouts (per-row backoff + max attempts inside). */
export function initCcartPayoutCron() {
  console.log("⏱️  [CCart Payout Cron] retrying pending/failed seller payouts (every 10 min)");
  return cron.schedule("*/10 * * * *", async () => {
    try {
      const r = await retryPendingCcartPayouts();
      if (r.checked || r.exhausted) console.log("[CCart Payout Cron]", JSON.stringify(r));
    } catch (err: any) {
      console.error("[CCart Payout Cron Error]:", err.message || err);
    }
  });
}
