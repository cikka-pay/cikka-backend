import cron from "node-cron";
import { pollShipwayStatuses, shipwayPollingEnabled } from "../services/shipwayPoller.service";

/** Every 8 hours (minute 17, off the busy :00 mark). Set SHIPWAY_POLLING_ENABLED=false once webhooks are paid for. */
export function initShipwayPollCron() {
  if (!shipwayPollingEnabled()) {
    console.log("⏱️  [Shipway Poll Cron] disabled (no credentials, mock mode, or SHIPWAY_POLLING_ENABLED=false)");
    return null;
  }
  console.log("⏱️  [Shipway Poll Cron] polling shipment status for open orders (every 8 h)");
  return cron.schedule("17 */8 * * *", async () => {
    try {
      const r = await pollShipwayStatuses();
      if (r.checked) console.log("[Shipway Poll Cron]", JSON.stringify(r));
    } catch (err: any) {
      console.error("[Shipway Poll Cron Error]:", err.message || err);
    }
  });
}
