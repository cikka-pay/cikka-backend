import cron from "node-cron";
import { computeBbpsRatio, RATIO_ALERT_THRESHOLD } from "../services/cardBillCache.service";

/** Daily 03:00 IST (21:30 UTC): rolling 30-day Setu fetches / successful BBPS payments. Alert only, never throttles. */
export function initBbpsRatioCron() {
  return cron.schedule("30 21 * * *", async () => {
    try {
      const r = await computeBbpsRatio();
      const line = `[BBPS Ratio] fetches=${r.fetches} payments=${r.payments} ratio=${r.ratio ?? "n/a"} window=${r.window.days}d`;
      if (r.alert) console.error(`${line} [ALERT] above ${RATIO_ALERT_THRESHOLD}`);
      else console.log(line);
    } catch (err: any) {
      console.error("[BBPS Ratio] failed:", err?.message || err);
    }
  });
}
