import cron from "node-cron";
import { computeBbpsRatio, RATIO_ALERT_THRESHOLD, runAutoBillFetch } from "../services/cardBillCache.service";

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

/** Daily 10:00 IST (04:30 UTC): fetch the new bill for consenting cards whose next bill is expected (once per cycle). */
export function initAutoBillFetchCron() {
  return cron.schedule("30 4 * * *", async () => {
    try {
      const r = await runAutoBillFetch();
      console.log(`[Auto Bill Fetch] due=${r.due} fetched=${r.fetched}`);
    } catch (err: any) {
      console.error("[Auto Bill Fetch] failed:", err?.message || err);
    }
  });
}
