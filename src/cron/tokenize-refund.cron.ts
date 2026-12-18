import cron from "node-cron";
import { retryPendingTokenizeRefunds } from "../services/tokenizeRefund.service";

/** Every 5 minutes: retry failed Rs 1 card-verification refunds. */
export function initTokenizeRefundCron() {
  console.log("⏱️  [Tokenize Refund Cron] retrying failed ₹1 verification refunds (every 5 min)");
  return cron.schedule("*/5 * * * *", async () => {
    try {
      const r = await retryPendingTokenizeRefunds();
      if (r.checked) console.log("[Tokenize Refund Cron]", JSON.stringify(r));
    } catch (err: any) {
      console.error("[Tokenize Refund Cron Error]:", err.message || err);
    }
  });
}
