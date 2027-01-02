/**
 * notificationEngine.service.ts — single entry point for every user notification.
 *
 *   notify({ userId, type, priority, title, body, url, ... })   // now or scheduled (sendAt)
 *   cancelByKey(cancelKey)                                       // instant queue purge (e.g. bill paid)
 *   processDueNotifications()                                    // worker (every minute)
 *
 * Guardrails live here only: quiet hours, per-tier weekly caps, fatigue throttle, dedupe, preferences.
 * Channels: push + in-app only (no SMS, by product decision). P3 is push-only (stored hidden: metadata.pushOnly).
 */
import { prisma } from "../config/prisma";
import { emitUserNotification } from "../utils/notificationBus";
import { getNotificationSettings } from "./notificationSettings.service";
import { resolveTemplate } from "./notificationTemplates.service";
import { dispatchExpoPushForNotification } from "../utils/expoPush";
import {
  applyQuietHours, evaluateCaps, FATIGUE_THRESHOLD, PROMO_IGNORED_AFTER_MS, WEEK_MS,
  type Channel, type Priority,
} from "./notificationRules";

export interface NotifyInput {
  userId: string;
  type: string;
  priority: Priority;
  title: string;
  body: string;
  url?: string;
  data?: Record<string, unknown>;
  channels?: Channel[];
  sendAt?: Date;
  cancelKey?: string;
  dedupeKey?: string;
  /** Revive a CANCELLED/PENDING row with the same dedupeKey (used when a fresh bill is fetched). */
  reschedule?: boolean;
}
export interface NotifyResult {
  id: string | null;
  status: "SENT" | "PENDING" | "SKIPPED" | "DUPLICATE" | "ERROR";
  notificationId?: string | null;
  reason?: string;
}

const MAX_ATTEMPTS = 3;

export function categoryForType(type: string, priority: Priority): string {
  if (type.startsWith("BILL_") || type.startsWith("GOLDEN_") || type.startsWith("NUDGE_")) return "bills";
  if (type.startsWith("ORDER_") || type.startsWith("RETURN_")) return "orders";
  if (priority === "P3" || priority === "P2") return "deals";
  return "rewards";
}

/** Legacy screen/params so older app builds keep routing from the push. */
export function legacyTargetFromUrl(url?: string): { screen: string; params?: Record<string, string> } {
  if (!url) return { screen: "notifications" };
  const m = /^cikka:\/\/([^/?]+)(?:\/([^?]*))?/.exec(url);
  if (!m) return { screen: "notifications" };
  const [, root, rest] = m;
  const seg = (rest || "").split("/").filter(Boolean);
  if (root === "orders") return { screen: "orders", params: seg[0] ? { highlightOrderId: seg[0] } : undefined };
  if (root === "wallet") return seg[0] === "vouchers" ? { screen: "my-coupons", params: seg[1] ? { voucherId: seg[1] } : undefined } : { screen: "wallet" };
  if (root === "pay") return { screen: "payment-history" };
  if (root === "mall" && seg[0] === "product" && seg[1]) return { screen: "mall-product", params: { productId: seg[1] } };
  if (root === "profile") return { screen: "profile" };
  return { screen: "notifications" };
}

async function prefsAllow(userId: string, category: string, priority: Priority): Promise<boolean> {
  const { getUserNotificationPreferences } = await import("../utils/userNotifications");
  const p = await getUserNotificationPreferences(userId);
  if (category === "bills" && priority !== "P0" && !p.billReminders) return false;
  if (category === "orders" && !p.mallUpdates) return false;
  if ((priority === "P2" || priority === "P3") && !p.campaignOffers) return false;
  return true;
}

export async function notify(input: NotifyInput, now = new Date()): Promise<NotifyResult> {
  try {
    if (!input.userId) return { id: null, status: "SKIPPED", reason: "NO_USER" };
    const dedupeKey = input.dedupeKey || `${input.type}:${input.userId}:${now.getTime()}:${Math.random().toString(36).slice(2, 8)}`;
    const sendAt = applyQuietHours(input.priority, input.sendAt ?? now);
    const channels: Channel[] = input.channels ?? (input.priority === "P3" ? ["push"] : ["push", "inapp"]);
    const data = {
      userId: input.userId, type: input.type, priority: input.priority, title: input.title, body: input.body,
      url: input.url ?? null, data: (input.data ?? undefined) as any, sendAt, cancelKey: input.cancelKey ?? null,
      dedupeKey, channels: channels as any,
    };
    let row;
    try {
      row = await prisma.scheduledNotification.create({ data });
    } catch (e: any) {
      if (e?.code !== "P2002") throw e;
      const existing = await prisma.scheduledNotification.findUnique({ where: { dedupeKey } });
      if (existing && input.reschedule && (existing.status === "CANCELLED" || existing.status === "PENDING")) {
        row = await prisma.scheduledNotification.update({
          where: { id: existing.id },
          data: { ...data, status: "PENDING", skipReason: null, attempts: 0 },
        });
      } else {
        return { id: existing?.id ?? null, status: "DUPLICATE", notificationId: existing?.notificationId };
      }
    }
    if (sendAt.getTime() <= now.getTime() + 2000) return await processRow(row.id, now);
    return { id: row.id, status: "PENDING" };
  } catch (err: any) {
    console.warn(`[NotificationEngine] notify(${input.type}) failed: ${err?.message || err}`);
    return { id: null, status: "ERROR", reason: String(err?.message || err) };
  }
}

/** Purge every still-pending notification with this cancelKey. Returns the number cancelled. */
export async function cancelByKey(cancelKey: string): Promise<number> {
  if (!cancelKey) return 0;
  try {
    const r = await prisma.scheduledNotification.updateMany({
      where: { cancelKey, status: { in: ["PENDING", "PROCESSING"] } },
      data: { status: "CANCELLED", skipReason: "CANCEL_KEY" },
    });
    return r.count;
  } catch (err: any) {
    console.warn(`[NotificationEngine] cancelByKey failed: ${err?.message || err}`);
    return 0;
  }
}

async function skip(id: string, reason: string): Promise<NotifyResult> {
  await prisma.scheduledNotification.update({ where: { id }, data: { status: "SKIPPED", skipReason: reason } });
  return { id, status: "SKIPPED", reason };
}

async function processRow(id: string, now: Date): Promise<NotifyResult> {
  const claim = await prisma.scheduledNotification.updateMany({
    where: { id, status: "PENDING" }, data: { status: "PROCESSING", attempts: { increment: 1 } },
  });
  if (claim.count === 0) return { id, status: "DUPLICATE" };
  const row = await prisma.scheduledNotification.findUnique({ where: { id } });
  if (!row) return { id, status: "ERROR" };
  const priority = row.priority as Priority;
  try {
    const held = applyQuietHours(priority, now);
    if (held.getTime() > now.getTime()) {
      await prisma.scheduledNotification.update({ where: { id }, data: { status: "PENDING", sendAt: held } });
      return { id, status: "PENDING" };
    }
    const category = categoryForType(row.type, priority);
    if (!(await prefsAllow(row.userId, category, priority))) return await skip(id, "USER_PREFS");

    // Admin dashboard controls (cikka-notification): category kill-switch + template override / disable.
    const adminSettings = await getNotificationSettings();
    if ((adminSettings.categories as Record<string, boolean>)[category] === false) return await skip(id, "ADMIN_CATEGORY_OFF");
    const rowData = (row.data && typeof row.data === "object" ? row.data : {}) as Record<string, unknown>;
    const tplVars: Record<string, string | number> = {};
    for (const [k, val] of Object.entries(rowData)) if (typeof val === "string" || typeof val === "number") tplVars[k] = val;
    const tpl = await resolveTemplate(row.type, tplVars);
    if (tpl.disabled) return await skip(id, "ADMIN_TEMPLATE_OFF");
    const finalTitle = tpl.title ?? row.title;
    const finalBody = tpl.body ?? row.body;

    // Campaigns an admin sends from cikka-notification have no frequency limit. Automatic promos stay capped.
    if ((priority === "P2" || priority === "P3") && row.type !== "PROMO_CAMPAIGN") {
      const since = new Date(now.getTime() - WEEK_MS);
      const [sameTier, promos, state] = await Promise.all([
        prisma.userNotification.count({ where: { userId: row.userId, priority, createdAt: { gte: since } } }),
        prisma.userNotification.count({ where: { userId: row.userId, priority: { in: ["P2", "P3"] }, createdAt: { gte: since } } }),
        prisma.notificationUserState.findUnique({ where: { userId: row.userId } }),
      ]);
      const verdict = evaluateCaps({ priority, sameTierLast7d: sameTier, promosLast7d: promos, consecutiveIgnored: state?.consecutiveIgnoredPromos ?? 0 });
      if (!verdict.allow) return await skip(id, verdict.reason || "CAP");
    }

    const channels = (Array.isArray(row.channels) ? row.channels : ["push", "inapp"]) as Channel[];
    const pushOnly = !channels.includes("inapp");
    const target = legacyTargetFromUrl(row.url ?? undefined);
    const extra = (row.data && typeof row.data === "object" ? row.data : {}) as Record<string, unknown>;
    const metadata = {
      ...extra, type: row.type, templateKey: row.type, priority, url: row.url ?? undefined,
      screen: target.screen, ...(target.params ? { params: target.params } : {}),
      ...(pushOnly ? { pushOnly: true } : {}), scheduledId: row.id,
    };
    const created = await prisma.userNotification.create({
      data: { userId: row.userId, category, title: finalTitle, body: finalBody, priority, url: row.url, metadata: metadata as any },
    });
    const payload = {
      id: created.id, category, type: row.type, title: finalTitle, desc: finalBody, time: "Just now", read: false,
      metadata: metadata as Record<string, unknown>, created_at: created.createdAt.toISOString(), createdAt: created.createdAt.toISOString(),
      url: row.url ?? null, priority,
    };
    if (!pushOnly) emitUserNotification(row.userId, payload as any);
    if (channels.includes("push")) void dispatchExpoPushForNotification(row.userId, payload as any);
    await prisma.scheduledNotification.update({ where: { id }, data: { status: "SENT", sentAt: now, notificationId: created.id } });
    return { id, status: "SENT", notificationId: created.id };
  } catch (err: any) {
    console.warn(`[NotificationEngine] deliver ${id} failed: ${err?.message || err}`);
    if (row.attempts >= MAX_ATTEMPTS) return await skip(id, "ERROR").catch(() => ({ id, status: "ERROR" as const }));
    await prisma.scheduledNotification.update({ where: { id }, data: { status: "PENDING", sendAt: new Date(now.getTime() + 5 * 60_000) } }).catch(() => {});
    return { id, status: "ERROR", reason: String(err?.message || err) };
  }
}

/** Worker: deliver everything due. Safe to run concurrently (rows are claimed PENDING -> PROCESSING). */
export async function processDueNotifications(now = new Date()): Promise<{ checked: number; sent: number }> {
  const due = await prisma.scheduledNotification.findMany({
    where: { status: "PENDING", sendAt: { lte: now } }, orderBy: { sendAt: "asc" }, take: 200, select: { id: true },
  });
  let sent = 0;
  for (const d of due) {
    const r = await processRow(d.id, now);
    if (r.status === "SENT") sent++;
  }
  return { checked: due.length, sent };
}

// ── Opened / app-open / fatigue ──────────────────────────────────────────────────────
export async function markOpened(userId: string, notificationId: string): Promise<{ found: boolean; firstOpen: boolean }> {
  const n = await prisma.userNotification.findFirst({ where: { id: notificationId, userId }, select: { id: true, priority: true } });
  if (!n) return { found: false, firstOpen: false };
  const r = await prisma.userNotification.updateMany({ where: { id: n.id, openedAt: null }, data: { openedAt: new Date(), read: true } });
  if (r.count > 0 && (n.priority === "P2" || n.priority === "P3")) {
    await prisma.notificationUserState.upsert({
      where: { userId }, update: { consecutiveIgnoredPromos: 0, throttledSince: null },
      create: { userId, consecutiveIgnoredPromos: 0 },
    });
  }
  return { found: true, firstOpen: r.count > 0 };
}

/** Called on app open (push-token register or POST /app-open): ends the promo throttle. */
export async function recordAppOpen(userId: string, now = new Date()): Promise<void> {
  try {
    await prisma.notificationUserState.upsert({
      where: { userId }, update: { lastAppOpenAt: now, consecutiveIgnoredPromos: 0, throttledSince: null },
      create: { userId, lastAppOpenAt: now },
    });
  } catch (err: any) {
    console.warn(`[NotificationEngine] recordAppOpen failed: ${err?.message || err}`);
  }
}

/** A P2/P3 promo unopened after 24h counts as ignored; 5 in a row throttles promos to 1/week until next app open. */
export async function sweepIgnoredPromos(now = new Date()): Promise<number> {
  const rows = await prisma.userNotification.findMany({
    where: { priority: { in: ["P2", "P3"] }, openedAt: null, ignoreCounted: false, createdAt: { lt: new Date(now.getTime() - PROMO_IGNORED_AFTER_MS) } },
    select: { id: true, userId: true }, take: 1000,
  });
  const byUser = new Map<string, string[]>();
  for (const r of rows) byUser.set(r.userId, [...(byUser.get(r.userId) ?? []), r.id]);
  for (const [userId, ids] of byUser) {
    await prisma.userNotification.updateMany({ where: { id: { in: ids } }, data: { ignoreCounted: true } });
    const st = await prisma.notificationUserState.upsert({
      where: { userId }, update: { consecutiveIgnoredPromos: { increment: ids.length } },
      create: { userId, consecutiveIgnoredPromos: ids.length },
    });
    if (st.consecutiveIgnoredPromos >= FATIGUE_THRESHOLD && !st.throttledSince) {
      await prisma.notificationUserState.update({ where: { userId }, data: { throttledSince: now } });
    }
  }
  return rows.length;
}
