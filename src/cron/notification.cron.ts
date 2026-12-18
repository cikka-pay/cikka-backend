import cron from "node-cron";
import { processDueNotifications, sweepIgnoredPromos } from "../services/notificationEngine.service";
import { runNudges, runVoucherExpiryReminders, syncAllBillNotifications } from "../services/notificationTriggers.service";

/**
 * Notification engine crons (all times IST):
 *  - every minute: deliver due ScheduledNotification rows
 *  - every 30 min: (re)schedule bill due-date reminders + Golden Hour; voucher 48h expiry; fatigue sweep
 *  - daily 10:30: P3 nudges (Zero-Fetch recharge, streak protection)
 */
export function initNotificationCron() {
  console.log("⏱️  [Notification Cron] worker every minute; bill sync every 30 min; nudges daily 10:30 IST");
  const guard = (label: string, fn: () => Promise<unknown>) => async () => {
    try { const r = await fn(); if (r && typeof r === "object") console.log(`[Notification Cron] ${label}`, JSON.stringify(r)); }
    catch (err: any) { console.error(`[Notification Cron Error] ${label}:`, err?.message || err); }
  };
  cron.schedule("* * * * *", guard("worker", async () => { const r = await processDueNotifications(); return r.sent ? r : null; }));
  cron.schedule("*/30 * * * *", guard("sync", async () => {
    await syncAllBillNotifications();
    await runVoucherExpiryReminders();
    await sweepIgnoredPromos();
  }));
  return cron.schedule("30 10 * * *", guard("nudges", () => runNudges()), { timezone: "Asia/Kolkata" });
}
