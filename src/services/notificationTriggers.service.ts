/**
 * notificationTriggers.service.ts — domain events -> notificationEngine.notify().
 * Every function is best-effort (never throws) so callers can fire-and-forget.
 * bill_id in cikka://pay/bill/{bill_id} is the CardBillCache.cardKey ("billerId:last4").
 */
import { prisma } from "../config/prisma";
import { notify, cancelByKey } from "./notificationEngine.service";
import {
  computeDueSchedule, copy, DUE_TITLES, dueReminderCopy, fmtDay, fmtMultiplier, fmtRupees, goldenHourEndCopy, goldenHourStartCopy,
  goldenHourStartAt, GOLDEN_END_AFTER_MS, istDayKey, istParts, links, STAGE_TYPE,
} from "./notificationRules";

const DAY = 86400_000;
const safe = async <T>(label: string, fn: () => Promise<T>): Promise<T | null> => {
  try { return await fn(); } catch (e: any) { console.warn(`[NotificationTriggers] ${label} failed: ${e?.message || e}`); return null; }
};

export const billCancelKey = (cardKey: string) => `bill:${cardKey}`;

const BANK_NAMES: Record<string, string> = {
  hdfc: "HDFC Bank", icici: "ICICI Bank", sbi: "SBI Card", axis: "Axis Bank", kotak: "Kotak", idfc: "IDFC FIRST", rbl: "RBL Bank",
  yes: "YES Bank", indusind: "IndusInd", federal: "Federal Bank", canara: "Canara Bank", au: "AU Bank", pnb: "PNB", hsbc: "HSBC",
  sbm: "SBM", union: "Union Bank", dbs: "DBS", indian: "Indian Bank", iob: "IOB", csb: "CSB", bandhan: "Bandhan", idbi: "IDBI", boi: "Bank of India", bob: "Bank of Baroda",
};
export async function bankLabel(billerId: string): Promise<string> {
  const { canonicalBank } = await import("./cardBillCache.service");
  const k = canonicalBank(billerId);
  return (k && BANK_NAMES[k]) || "Credit Card";
}

// ── Bill reminders + Golden Hour ─────────────────────────────────────────────────────
/** (Re)schedule due-date reminders and Golden Hour alerts for all of a user's unpaid cached bills. Idempotent. */
export async function scheduleBillNotifications(userId: string, now = new Date()): Promise<number> {
  const r = await safe("scheduleBillNotifications", async () => {
    const cs = await import("./cardBillCache.service");
    const rows = await prisma.cardBillCache.findMany({ where: { userId } });
    const primary = await cs.computePrimaryCardKey(userId, now);
    let n = 0;
    for (const row of rows) {
      const cancelKey = billCancelKey(row.cardKey);
      const amount = Number(row.billAmount);
      if (!row.dueDate || !(amount > 0)) { await cancelByKey(cancelKey); continue; }
      const bank = await bankLabel(row.billerId);
      const dueDay = istDayKey(row.dueDate);
      for (const s of computeDueSchedule(row.dueDate, now)) {
        await notify({
          userId, type: STAGE_TYPE[s.stage], priority: "P1", title: DUE_TITLES[s.stage],
          body: dueReminderCopy(s.stage, { bank, amount, dueDate: row.dueDate }), url: links.bill(row.cardKey),
          data: { cardKey: row.cardKey, billId: row.id, stage: s.stage, dueDate: dueDay, bank, amount: fmtRupees(amount), dueDay: fmtDay(row.dueDate) },
          sendAt: s.sendAt, cancelKey, dedupeKey: `due:${row.cardKey}:${dueDay}:${s.stage}`, reschedule: true,
        }, now);
        n++;
      }
      const left = cs.dueDaysLeft(row.dueDate, now);
      if (row.cardKey === primary && left !== null && left >= 0 && left < 7) {
        const mult = cs.goldenHourMultiplier(); // the REAL multiplier the backend awards
        const entry = new Date(row.dueDate.getTime() - 6 * DAY);
        const startAt = goldenHourStartAt(new Date(Math.max(entry.getTime(), now.getTime())));
        const base = { userId, priority: "P1" as const, url: links.billGolden(row.cardKey), cancelKey, reschedule: true,
          data: { cardKey: row.cardKey, billId: row.id, multiplier: fmtMultiplier(mult), dueDate: dueDay, bank, amount: fmtRupees(amount) } };
        await notify({ ...base, type: "GOLDEN_HOUR_START", title: "Golden Hour is LIVE", body: goldenHourStartCopy({ bank, amount, multiplier: mult }),
          sendAt: startAt, dedupeKey: `golden:${row.cardKey}:${dueDay}:start` }, now);
        await notify({ ...base, type: "GOLDEN_HOUR_END", title: "Golden Hour ending soon", body: goldenHourEndCopy({ bank, amount, multiplier: mult }),
          sendAt: new Date(startAt.getTime() + GOLDEN_END_AFTER_MS), dedupeKey: `golden:${row.cardKey}:${dueDay}:end` }, now);
        n += 2;
      }
    }
    return n;
  });
  return r ?? 0;
}

/** Cron: sweep all users with an unpaid bill due within the next ~11 days. */
export async function syncAllBillNotifications(now = new Date()): Promise<number> {
  const rows = await prisma.cardBillCache.findMany({
    where: { billAmount: { gt: 0 }, dueDate: { gte: new Date(now.getTime() - DAY), lte: new Date(now.getTime() + 11 * DAY) } },
    select: { userId: true }, distinct: ["userId"], take: 5000,
  });
  for (const r of rows) await scheduleBillNotifications(r.userId, now);
  return rows.length;
}

/** A new bill cycle was picked up automatically: tell the user it is ready to pay. */
export async function notifyBillFetched(p: { userId: string; cardKey: string }) {
  await safe("notifyBillFetched", async () => {
    const row = await prisma.cardBillCache.findUnique({ where: { userId_cardKey: { userId: p.userId, cardKey: p.cardKey } } });
    if (!row || !row.dueDate || !(Number(row.billAmount) > 0)) return;
    const bank = await bankLabel(row.billerId);
    const amount = Number(row.billAmount);
    const dueDay = istDayKey(row.dueDate);
    await notify({
      userId: p.userId, type: "BILL_FETCHED", priority: "P1", title: "Your new bill is ready",
      body: `Your ${bank} bill of ₹${fmtRupees(amount)} is ready, due ${fmtDay(row.dueDate)}. Pay it on Cikka Pay and earn rewards.`,
      url: links.bill(row.cardKey),
      data: { cardKey: row.cardKey, billId: row.id, bank, amount: fmtRupees(amount), dueDay: fmtDay(row.dueDate) },
      dedupeKey: `billfetched:${row.cardKey}:${dueDay}`,
    });
  });
}

// ── Events ───────────────────────────────────────────────────────────────────────────
export async function notifyBillPaid(p: { userId: string; txnId: string; amount: number; biller: string; cashback?: number; points?: number }) {
  await safe("notifyBillPaid", async () => {
    await notify({
      userId: p.userId, type: "BILL_PAID", priority: "P0", title: "Payment successful",
      body: copy.billPaid({ amount: p.amount, biller: p.biller, cashback: p.cashback, points: p.points }),
      url: links.walletRewards(), dedupeKey: `billpaid:${p.txnId}`,
      data: { txnId: p.txnId, amount: fmtRupees(p.amount), biller: p.biller,
        rewardsLine: copy.billPaid({ amount: p.amount, biller: p.biller, cashback: p.cashback, points: p.points }).slice(`✅ Paid ₹${fmtRupees(p.amount)} to ${p.biller}!`.length) },
    });
    await notify({
      userId: p.userId, type: "BRIDGE_PAY_TO_MALL", priority: "P2", title: "Rewards Wallet boosted", body: copy.bridge(),
      url: links.mallUnder5000(), sendAt: new Date(Date.now() + 10 * 60_000), dedupeKey: `bridge:${p.txnId}`,
    });
  });
}

export const notifyMallOrderPlaced = (p: { userId: string; razorpayOrderId: string; orderNo: string; cashback?: number; points?: number }) =>
  safe("notifyMallOrderPlaced", () => notify({
    userId: p.userId, type: "ORDER_PLACED", priority: "P0", title: "Order placed",
    body: copy.mallOrder({ orderNo: p.orderNo, cashback: p.cashback, points: p.points }), url: links.walletRewards(),
    data: { orderNumber: p.orderNo, rewardsLine: copy.mallOrder({ orderNo: p.orderNo, cashback: p.cashback, points: p.points }).slice(`🛍️ Order #${p.orderNo} placed! `.length) },
    dedupeKey: `order-placed:${p.razorpayOrderId}`,
  }));

export const notifyCcartOrder = (p: { userId: string; orderId: string; orderNo: string; points: number }) =>
  safe("notifyCcartOrder", () => notify({
    userId: p.userId, type: "ORDER_CCART_CONFIRMED", priority: "P0", title: "Order confirmed",
    body: copy.ccartOrder(p.orderNo, p.points), url: links.order(p.orderId), dedupeKey: `order-ccart:${p.orderId}`,
    data: { orderNumber: p.orderNo, points: fmtRupees(p.points) },
  }));

export const notifyProfileBonus = (userId: string) =>
  safe("notifyProfileBonus", () => notify({
    userId, type: "WALLET_WELCOME_BONUS", priority: "P0", title: "Welcome Bonus Unlocked", body: copy.profileBonus(),
    url: links.walletMain(), dedupeKey: `welcome-bonus:${userId}`,
  }));

export const notifyReferral = (p: { userId: string; kind: "held" | "unlocked" | "reversed"; points: number; friend?: string; refId: string }) =>
  safe("notifyReferral", () => notify({
    userId: p.userId, type: `WALLET_REFERRAL_${p.kind.toUpperCase()}`, priority: "P0", title: "Referral update",
    body: p.kind === "held" ? copy.referralHeld(p.friend || "Your friend", p.points) : p.kind === "unlocked" ? copy.referralUnlocked(p.points) : copy.referralReversed(p.points),
    url: links.walletRewards(), dedupeKey: `referral:${p.kind}:${p.refId}`,
    data: { friend: p.friend || "Your friend", points: fmtRupees(p.points) },
  }));

export const notifyVoucherRedeemed = (p: { userId: string; voucherId: string; value: number; brand: string }) =>
  safe("notifyVoucherRedeemed", () => notify({
    userId: p.userId, type: "WALLET_VOUCHER_UNLOCKED", priority: "P0", title: "Voucher unlocked",
    body: copy.voucherRedeemed(p.value, p.brand), url: links.voucher(p.voucherId), dedupeKey: `voucher:${p.voucherId}`,
    data: { value: fmtRupees(p.value), brand: p.brand },
  }));

export type OrderKind = "SHIPPED" | "OFD" | "DELIVERED" | "CANCELLED" | "RETURN_APPROVED" | "RETURN_DECLINED";
export async function notifyOrderMilestone(p: { userId?: string | null; orderId: string; orderNo: string; kind: OrderKind; product?: string; reason?: string; dedupeSuffix?: string }) {
  if (!p.userId) return null;
  const product = p.product || "your item";
  const map: Record<OrderKind, { title: string; body: string }> = {
    SHIPPED: { title: "Order shipped", body: copy.shipped(p.orderNo, product) },
    OFD: { title: "Arriving today", body: copy.ofd(p.orderNo) },
    DELIVERED: { title: "Order delivered", body: copy.delivered(p.orderNo) },
    CANCELLED: { title: "Order cancelled", body: copy.cancelled(p.orderNo) },
    RETURN_APPROVED: { title: "Return approved", body: copy.returnApproved(p.orderNo) },
    RETURN_DECLINED: { title: "Return declined", body: copy.returnDeclined(p.orderNo, p.reason || "see order for details") },
  };
  return safe("notifyOrderMilestone", async () => {
    const r = await notify({
      userId: p.userId!, type: `ORDER_${p.kind}`, priority: "P0", title: map[p.kind].title, body: map[p.kind].body,
      url: links.order(p.orderId), data: { orderId: p.orderId, orderNumber: p.orderNo, product, reason: p.reason || "see order for details" },
      dedupeKey: `order:${p.orderId}:${p.kind}${p.dedupeSuffix ? ":" + p.dedupeSuffix : ""}`,
    });
    if (p.kind === "DELIVERED") {
      await notify({
        userId: p.userId!, type: "ORDER_RATING_ASK", priority: "P0", title: "Rate your order", body: copy.rate(product),
        url: links.order(p.orderId), sendAt: new Date(Date.now() + 24 * 3600_000), dedupeKey: `order:${p.orderId}:RATING`,
        data: { orderNumber: p.orderNo, product },
      });
    }
    return r;
  });
}

// ── Nudges (P3, push only) ───────────────────────────────────────────────────────────
const ZERO_FETCH_RE = /prepaid|recharge|fastag|ncmc|ott|subscription/i;
export const ZERO_FETCH_NUDGE_DAYS = 26;
export const ZERO_FETCH_MIN_FETCHES = 3;

/**
 * Heuristic (documented in NOTIFICATION_ENGINE.md): nudge when
 *  (a) the user's last successful prepaid/FASTag/NCMC/OTT payment was >= 26 days ago, or
 *  (b) >= 3 counted bill fetches in 14 days and no successful payment of any kind in those 14 days.
 */
export function shouldZeroFetchNudge(a: { lastRechargeAt: Date | null; fetches14d: number; payments14d: number }, now: Date): boolean {
  if (a.lastRechargeAt && now.getTime() - a.lastRechargeAt.getTime() >= ZERO_FETCH_NUDGE_DAYS * DAY) return true;
  return a.fetches14d >= ZERO_FETCH_MIN_FETCHES && a.payments14d === 0;
}

export async function runNudges(now = new Date()): Promise<{ zeroFetch: number; streak: number }> {
  let zeroFetch = 0, streak = 0;
  await safe("runNudges", async () => {
    const since14 = new Date(now.getTime() - 14 * DAY);
    const users = await prisma.userPushToken.findMany({ select: { userId: true }, distinct: ["userId"], take: 5000 });
    const week = `${istParts(now).y}-${Math.floor(now.getTime() / (7 * DAY))}`;
    for (const { userId } of users) {
      const [paid, fetches] = await Promise.all([
        prisma.bbpsTransaction.findMany({ where: { userId, status: "SUCCESS" }, orderBy: { createdAt: "desc" }, take: 40, select: { createdAt: true, category: true, billerName: true } }),
        prisma.billFetchLog.count({ where: { userId, outcome: "SETU_CALL", createdAt: { gte: since14 } } }),
      ]);
      const lastRecharge = paid.find((t) => ZERO_FETCH_RE.test(t.category || ""));
      if (shouldZeroFetchNudge({ lastRechargeAt: lastRecharge?.createdAt ?? null, fetches14d: fetches, payments14d: paid.filter((t) => t.createdAt >= since14).length }, now)) {
        const r = await notify({
          userId, type: "NUDGE_ZERO_FETCH", priority: "P3", title: "Quick recharge", body: copy.zeroFetchNudge(lastRecharge?.billerName || "Mobile"),
          url: links.pay(), dedupeKey: `nudge:zf:${userId}:${week}`, data: { biller: lastRecharge?.billerName || "Mobile" },
        }, now);
        if (r.status === "SENT" || r.status === "PENDING") zeroFetch++;
      }
    }
    // Streak protection: T-4 days or the 28th (IST), paid last month, not yet this month.
    const cs = await import("./cardBillCache.service");
    const month = cs.istMonthKey(now);
    const prev = (() => { const [y, m] = month.split("-").map(Number); return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`; })();
    const rows = await prisma.cardBillCache.findMany({ where: { streakCount: { gte: 1 }, lastStreakMonth: prev }, take: 5000 });
    for (const row of rows) {
      const left = cs.dueDaysLeft(row.dueDate, now);
      if (!(istParts(now).d === 28 || left === 4)) continue;
      const r = await notify({
        userId: row.userId, type: "NUDGE_STREAK", priority: "P3", title: "Protect your streak", body: copy.streak(await bankLabel(row.billerId)),
        url: links.bill(row.cardKey), dedupeKey: `nudge:streak:${row.cardKey}:${month}`, data: { bank: await bankLabel(row.billerId) },
      }, now);
      if (r.status === "SENT" || r.status === "PENDING") streak++;
    }
  });
  return { zeroFetch, streak };
}

/** Voucher expiring in <= 48h (only vouchers with a validTill; "Never Expires" coupons are skipped). */
export async function runVoucherExpiryReminders(now = new Date()): Promise<number> {
  const r = await safe("voucherExpiry", async () => {
    const vs = await prisma.userVoucher.findMany({
      where: { status: "ACTIVE", validTill: { gt: now, lte: new Date(now.getTime() + 48 * 3600_000) } }, take: 1000,
    });
    for (const v of vs) {
      await notify({
        userId: v.userId, type: "WALLET_VOUCHER_EXPIRING", priority: "P0", title: "Voucher expiring",
        body: copy.voucherExpiring(Number(v.denomination ?? v.amount ?? 0), v.brandTitle || v.brandName || "gift"),
        url: links.voucher(v.id), dedupeKey: `voucher-exp:${v.id}`,
        data: { value: fmtRupees(Number(v.denomination ?? v.amount ?? 0)), brand: v.brandTitle || v.brandName || "gift" },
      }, now);
    }
    return vs.length;
  });
  return r ?? 0;
}

// ── Admin broadcasts (P3) ────────────────────────────────────────────────────────────
async function audience(userIds?: string[]): Promise<string[]> {
  if (userIds?.length) return userIds;
  const rows = await prisma.userPushToken.findMany({ select: { userId: true }, distinct: ["userId"], take: 20000 });
  return rows.map((r) => r.userId);
}
export async function broadcastDrop(p: { brand: string; product: string; productId: string; userIds?: string[] }) {
  const ids = await audience(p.userIds);
  let queued = 0;
  for (const userId of ids) {
    const r = await notify({
      userId, type: "PROMO_DROP", priority: "P3", title: "Just dropped", body: copy.drop(p.brand, p.product),
      url: links.product(p.productId), dedupeKey: `drop:${p.productId}:${userId}`, data: { brand: p.brand, product: p.product },
    });
    if (r.status === "SENT" || r.status === "PENDING") queued++;
  }
  return { audience: ids.length, queued };
}
export async function broadcastEvent(p: { name: string; eventId: string; userIds?: string[] }) {
  const ids = await audience(p.userIds);
  let queued = 0;
  for (const userId of ids) {
    const r = await notify({
      userId, type: "PROMO_EVENT", priority: "P3", title: p.name, body: copy.event(p.name),
      url: links.event(p.eventId), dedupeKey: `event:${p.eventId}:${userId}`, data: { name: p.name },
    });
    if (r.status === "SENT" || r.status === "PENDING") queued++;
  }
  return { audience: ids.length, queued };
}

export { fmtRupees };
