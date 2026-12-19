import cron from "node-cron";
import { prisma } from "../config/prisma";
import { NotificationType, ReturnStatus } from "../generated/prisma/client";
import { metaWhatsAppService } from "../services/meta-whatsapp.service";
import { retryPendingRtoReversals } from "../services/orderSettlement.service";
import { createUserNotificationSafely } from "../utils/userNotifications";

/** Seller decision SLA for a customer return: reminder at 24h, escalation to admin/support at 48h. */
export const RETURN_REMINDER_HOURS = 24;
export const RETURN_ESCALATION_HOURS = 48;
const HOUR = 3_600_000;

type PendingReturn = {
  id: string;
  createdAt: Date;
  reason: string | null;
  sellerReminderAt: Date | null;
  escalatedAt: Date | null;
  product: { name: string } | null;
  order: { id: string; orderNumber: string; sellerId: string; userId: string | null; seller: any };
};

/** Pure decision: which SLA action a pending return needs right now. */
export function returnSlaAction(
  ret: { createdAt: Date; sellerReminderAt: Date | null; escalatedAt: Date | null },
  now = new Date()
): "ESCALATE" | "REMIND" | "NONE" {
  const age = now.getTime() - ret.createdAt.getTime();
  if (age >= RETURN_ESCALATION_HOURS * HOUR && !ret.escalatedAt) return "ESCALATE";
  if (age >= RETURN_REMINDER_HOURS * HOUR && !ret.sellerReminderAt && !ret.escalatedAt) return "REMIND";
  return "NONE";
}

export async function checkReturnSellerSla(now = new Date()) {
  let pending: PendingReturn[] = [];
  try {
    pending = (await prisma.return.findMany({
      where: { status: ReturnStatus.REQUESTED, isExchange: false, escalatedAt: null },
      include: { product: { select: { name: true } }, order: { include: { seller: { include: { onboarding: true } } } } },
    })) as any;
  } catch (err: any) {
    console.warn(`[Return Seller SLA] query skipped: ${err.message}`);
    return { reminded: 0, escalated: 0 };
  }

  let reminded = 0;
  let escalated = 0;
  for (const ret of pending) {
    const action = returnSlaAction(ret, now);
    if (action === "NONE") continue;
    try {
      if (action === "REMIND") {
        // Claim the reminder atomically so overlapping runs send it once.
        const claim = await prisma.return.updateMany({
          where: { id: ret.id, sellerReminderAt: null, status: ReturnStatus.REQUESTED },
          data: { sellerReminderAt: now },
        });
        if (claim.count === 0) continue;
        await prisma.notification.create({
          data: {
            sellerId: ret.order.sellerId,
            type: NotificationType.ORDER,
            title: `Reminder: return decision due (#${ret.order.orderNumber})`,
            body: `A return request for ${ret.product?.name || "an item"} has been waiting 24 hours. Approve or reject it within the next 24 hours, or it will be escalated to Cikka support.`,
            metadata: { returnId: ret.id, orderId: ret.order.id, type: "RETURN_SLA_24H_REMINDER" },
          },
        }).catch(() => {});
        const phone = ret.order.seller?.phone || ret.order.seller?.onboarding?.signatoryMobile;
        if (phone) {
          const wa = await metaWhatsAppService
            .sendReturnRequestAlert({
              sellerPhone: phone,
              sellerName: ret.order.seller?.businessName,
              orderNumber: ret.order.orderNumber,
              productName: ret.product?.name || "Product",
              reason: ret.reason || "",
              slaHours: RETURN_ESCALATION_HOURS - RETURN_REMINDER_HOURS,
              isReminder: true,
            })
            .catch((e: any) => ({ success: false, error: e?.message }));
          if (!wa.success) console.warn(`[Return Seller SLA] WhatsApp reminder failed for return ${ret.id}: ${(wa as any).error}`);
        }
        reminded++;
      } else {
        const claim = await prisma.return.updateMany({
          where: { id: ret.id, escalatedAt: null, status: ReturnStatus.REQUESTED },
          data: { escalatedAt: now },
        });
        if (claim.count === 0) continue;
        console.error(`[Return Seller SLA][ALERT] return ${ret.id} (#${ret.order.orderNumber}) escalated: no seller decision in ${RETURN_ESCALATION_HOURS}h.`);
        await prisma.notification.create({
          data: {
            sellerId: ret.order.sellerId,
            type: NotificationType.SYSTEM,
            title: `Escalated to Cikka support: return #${ret.order.orderNumber}`,
            body: `You did not decide on this return within ${RETURN_ESCALATION_HOURS} hours. It has been escalated to Cikka support.`,
            metadata: { returnId: ret.id, orderId: ret.order.id, type: "RETURN_SLA_ESCALATED" },
          },
        }).catch(() => {});
        if (ret.order.userId) {
          // Tell the buyer too: the seller didn't respond and support has taken over.
          await createUserNotificationSafely({
            userId: ret.order.userId,
            category: "orders",
            templateKey: "RETURN_ESCALATED",
            vars: { orderNumber: ret.order.orderNumber, hours: RETURN_ESCALATION_HOURS },
            title: `Your return is with support · #${ret.order.orderNumber}`,
            body: `The seller hasn't responded to your return request within ${RETURN_ESCALATION_HOURS} hours, so we escalated it to Cikka support. We'll update you soon.`,
            screen: "orders",
            params: { highlightOrderId: ret.order.id, orderNumber: ret.order.orderNumber },
            actionLabel: "Track Order",
            metadata: { type: "RETURN_ESCALATED", orderId: ret.order.id, orderNumber: ret.order.orderNumber, returnId: ret.id },
          }).catch((e: any) => console.warn(`[Return Seller SLA] buyer notification failed for return ${ret.id}: ${e.message}`));
          await prisma.supportTicket
            .create({
              data: {
                ticketNumber: `RET-${Date.now().toString(36).toUpperCase()}-${ret.id.slice(0, 4).toUpperCase()}`,
                userId: ret.order.userId,
                subject: `Return awaiting seller decision > ${RETURN_ESCALATION_HOURS}h (#${ret.order.orderNumber})`,
                category: "MALL_ORDER",
                priority: "URGENT",
                description: `Return ${ret.id} for order #${ret.order.orderNumber} had no seller decision after ${RETURN_ESCALATION_HOURS} hours. Admin action needed (approve / reject on the seller's behalf).`,
                orderId: ret.order.id,
              },
            })
            .catch((e: any) => console.warn(`[Return Seller SLA] support ticket failed for return ${ret.id}: ${e.message}`));
        }
        escalated++;
      }
    } catch (err: any) {
      console.error(`[Return Seller SLA] return ${ret.id}: ${err.message}`);
    }
  }
  return { reminded, escalated };
}

/** Approved returns whose parcel never arrived / settled: surface to ops (refund happens only on receipt). */
export async function alertStalledApprovedReturns(now = new Date(), days = 10) {
  const cutoff = new Date(now.getTime() - days * 24 * HOUR);
  const stalled = await prisma.return.findMany({
    where: { status: ReturnStatus.APPROVED, isExchange: false, settledAt: null, updatedAt: { lt: cutoff } },
    select: { id: true, orderId: true },
    take: 50,
  });
  for (const r of stalled) console.error(`[Return Seller SLA][ALERT] return ${r.id} (order ${r.orderId}) approved > ${days} days ago, still not received/settled.`);
  return stalled.length;
}

/** Hourly: seller return SLA (24h reminder / 48h escalation) + retry of failed RTO / Shipway-cancel reversals. */
export async function runReturnSellerSlaJobs() {
  await checkReturnSellerSla();
  await retryPendingRtoReversals();
  await alertStalledApprovedReturns().catch((e: any) => console.warn(`[Return Seller SLA] stalled check failed: ${e.message}`));
}

/** The ONLY return-SLA cron. It never suspends or strikes sellers. */
export function initReturnSellerSlaCron() {
  console.log("⏱️  [Return SLA Cron] 24h seller reminder / 48h escalation + reversal retries (hourly)");
  return cron.schedule("5 * * * *", async () => {
    try {
      await runReturnSellerSlaJobs();
    } catch (err: any) {
      console.error("[Return Seller SLA Cron Error]:", err.message || err);
    }
  });
}
