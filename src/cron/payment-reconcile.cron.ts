import cron from "node-cron";
import { reconcilePaymentIntents } from "../services/paymentIntent.service";

/** Every 5 minutes: refund captured payments that never produced an order (app crashed after paying). */
export function initPaymentReconcileCron() {
  console.log("⏱️  [Payment Reconcile Cron] refunding orphaned captured payments (every 5 min)");
  return cron.schedule("*/5 * * * *", async () => {
    try {
      const r = await reconcilePaymentIntents();
      if (r.checked) console.log("[Payment Reconcile Cron]", JSON.stringify(r));
    } catch (err: any) {
      console.error("[Payment Reconcile Cron Error]:", err.message || err);
    }
  });
}
