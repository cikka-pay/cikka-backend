import cron from "node-cron";
import { prisma } from "../config/prisma";
import { sweepPendingBbpsRewards } from "../services/billpayWebhook.service";
import { sweepExpiredMallCashbackReservations } from "../services/mallCashback.service";

/** Every 10 min: restore never-captured Mall cashback reservations, alert on stuck Hubble orders. */
export function initPaymentHardeningCron() {
  return cron.schedule("*/10 * * * *", async () => {
    try {
      const restored = await sweepExpiredMallCashbackReservations(120);
      if (restored) console.log(`[PaymentHardening Cron] restored ${restored} expired cashback reservations`);
      await sweepPendingBbpsRewards();
      const stuck = await prisma.hubbleOrder.findMany({
        where: { status: "PENDING_RECONCILE", updatedAt: { lt: new Date(Date.now() - 15 * 60_000) } },
        select: { orderReference: true, userId: true, points: true },
        take: 50,
      });
      for (const o of stuck) {
        console.error(`[HubbleController][ALERT] order ${o.orderReference} user=${o.userId} points=${o.points} still PENDING_RECONCILE: manual reconcile with partner required`);
      }
    } catch (err: any) {
      console.error("[PaymentHardening Cron] failed:", err?.message || err);
    }
  });
}
