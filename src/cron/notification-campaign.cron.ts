import cron from "node-cron";
import { processScheduledCampaigns } from "../services/notificationAdmin.service";

/** Every minute: send scheduled admin campaigns that have come due. */
export function initNotificationCampaignCron() {
  let running = false;
  return cron.schedule("* * * * *", async () => {
    if (running) return;
    running = true;
    try {
      await processScheduledCampaigns();
    } catch (err: any) {
      console.error("[Notification Campaign Cron] failed:", err?.message || err);
    } finally {
      running = false;
    }
  });
}
