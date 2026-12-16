import cron from "node-cron";
import { runReferralSweep } from "../services/referral.service";

/** Every 15 min: release matured Mall holds, reverse dead ones, retry missed referral triggers. */
export function initReferralCron() {
  return cron.schedule("*/15 * * * *", async () => {
    try {
      const r = await runReferralSweep();
      if (r.skipped) return;
      if (r.created || r.bbpsSettled || r.bbpsFlagged || r.mall.released || r.mall.reversed || r.mall.flagged || r.reconciled.credited || r.reconciled.debited) console.log("[Referral Cron]", JSON.stringify(r));
    } catch (err: any) {
      console.error("[Referral Cron] sweep failed:", err?.message || err);
    }
  });
}
