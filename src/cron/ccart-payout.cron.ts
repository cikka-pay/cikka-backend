import cron from "node-cron";
import { retryPendingCcartPayouts, retryPendingMallPayouts } from "../services/ccartPayout.service";

/** Every 10 minutes: retry PENDING_TRANSFER / FAILED seller payouts (C-Cart + Mall; per-row backoff + max attempts inside). */
export function initCcartPayoutCron() {
  console.log("⏱️  [Payout Cron] retrying pending/failed seller payouts (every 10 min)");
  return cron.schedule("*/10 * * * *", async () => {
    try {
      const r = await retryPendingCcartPayouts();
      if (r.checked || r.exhausted) console.log("[CCart Payout Cron]", JSON.stringify(r));
    } catch (err: any) {
      console.error("[CCart Payout Cron Error]:", err.message || err);
    }
    try {
      const m = await retryPendingMallPayouts();
      if (m.checked || m.exhausted) console.log("[Mall Payout Cron]", JSON.stringify(m));
    } catch (err: any) {
      console.error("[Mall Payout Cron Error]:", err.message || err);
    }
  });
}
