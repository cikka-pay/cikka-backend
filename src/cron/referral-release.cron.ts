import cron from "node-cron";
import { releaseDueReferralRewards } from "../services/referral.service";

/**
 * Referral rewards: every 15 minutes, unlock Cikka Mall rewards whose order is delivered and past its
 * return window, and cancel ones whose orders were cancelled / refused (RTO) / returned.
 */
export function initReferralReleaseCron() {
  console.log("⏱️  [Referral Cron] Initializing referral reward release monitor (every 15 min)...");
  return cron.schedule("*/15 * * * *", async () => {
    try {
      const { checked } = await releaseDueReferralRewards();
      if (checked > 0) console.log(`[Referral Cron] checked ${checked} held referral reward(s)`);
    } catch (err: any) {
      console.error("[Referral Cron Error]:", err?.message || err);
    }
  });
}
