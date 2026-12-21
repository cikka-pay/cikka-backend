import cron from "node-cron";
import { purgeDueAccounts } from "../services/accountDeletion.service";

/** Hourly: purge accounts whose 14-day deletion grace period has ended (postponed while orders are in flight). */
export function initAccountDeletionCron() {
  return cron.schedule("17 * * * *", async () => {
    try {
      const r = await purgeDueAccounts();
      if (r.purged || r.postponed || r.failed) console.log("[Account Deletion Cron]", JSON.stringify(r));
    } catch (err: any) {
      console.error("[Account Deletion Cron] sweep failed:", err?.message || err);
    }
  });
}
