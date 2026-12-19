import { prisma } from "../config/prisma";
import { emitUserNotification, type LiveUserNotificationPayload } from "./notificationBus";
import { dispatchExpoPushForNotification } from "./expoPush";
import { resolveTemplate } from "../services/notificationTemplates.service";
import { getNotificationSettings } from "../services/notificationSettings.service";

export const PREFS_SENTINEL_CATEGORY = "__prefs__";

export interface UserNotificationPreferences {
  billReminders: boolean;
  mallUpdates: boolean;
  campaignOffers: boolean;
}

export const DEFAULT_USER_NOTIFICATION_PREFERENCES: UserNotificationPreferences = {
  billReminders: true,
  mallUpdates: true,
  campaignOffers: true,
};

export type NotificationTargetScreen =
  | "wallet"
  | "complete-profile"
  | "orders"
  | "my-coupons"
  | "payment-history"
  | "mall-product"
  | "reward-product"
  | "security-settings"
  | "profile"
  | "notifications";

export interface NotificationTargetInput {
  screen: NotificationTargetScreen;
  params?: Record<string, string | number | boolean | undefined>;
  actionLabel?: string;
}

export interface WalletNotificationMeta extends Partial<NotificationTargetInput> {
  category?: string;
  title?: string;
  body?: string;
  extra?: Record<string, unknown>;
}

export interface CreateUserNotificationInput {
  userId: string;
  category: string;
  title: string;
  body: string;
  screen?: NotificationTargetScreen;
  params?: Record<string, string | number | boolean | undefined>;
  actionLabel?: string;
  metadata?: Record<string, unknown>;
  /** Admin-editable template key (see notificationTemplates.service). Enables override / disable from the dashboard. */
  templateKey?: string;
  /** Values for {{placeholders}} in the admin template. */
  vars?: Record<string, string | number | undefined | null>;
}

type PrismaLikeClient = {
  userNotification: {
    create: typeof prisma.userNotification.create;
  };
};

function compactRecord(
  input?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!input) return undefined;
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) {
      cleaned[key] = value;
    }
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

export function buildNotificationMetadata(
  target?: Partial<NotificationTargetInput>,
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  const base = compactRecord(extra) ?? {};
  const cleanParams = compactRecord(target?.params as Record<string, unknown> | undefined);

  return {
    ...base,
    ...(target?.screen ? { screen: target.screen } : {}),
    ...(cleanParams ? { params: cleanParams } : {}),
    ...(target?.actionLabel ? { actionLabel: target.actionLabel } : {}),
  };
}

export function defaultNotificationTargetForWalletTx(
  txType: string,
  opts?: { orderId?: string; redemptionId?: string; cashPaiseDelta?: number },
): NotificationTargetInput {
  if (txType === "EARN_BBPS" || txType === "DEBIT_BBPS") {
    return {
      screen: "payment-history",
      params: { initialFilter: "utilities" },
      actionLabel: "View Receipt",
    };
  }

  if (
    txType === "EARN_ORDER" ||
    (txType === "DEBIT_REFUND" && opts?.orderId)
  ) {
    return {
      screen: "orders",
      params: opts?.orderId ? { highlightOrderId: opts.orderId } : undefined,
      actionLabel: "View Order",
    };
  }

  if (txType === "EARN_CASHBACK" || txType === "CASHBACK_REDEEM") {
    return {
      screen: "wallet",
      params: { tab: "cashback" },
      actionLabel: "Open Wallet",
    };
  }

  return {
    screen: "wallet",
    params: {
      tab: opts?.cashPaiseDelta && opts.cashPaiseDelta !== 0 ? "cashback" : "points",
    },
    actionLabel: "Open Wallet",
  };
}

const WALLET_CREDIT_OR_CASHBACK_TX_TYPES = new Set([
  "EARN_ORDER",
  "EARN_CASHBACK",
  "EARN_BBPS",
  "EARN_SIGNUP",
  "EARN_REFERRAL",
  "EARN_ADMIN",
  "REDEEM_REWARD",
  "CASHBACK_REDEEM",
  "DEBIT_BBPS",
  "DEBIT_EXPIRY",
  "DEBIT_REFUND",
  "DEBIT_ADMIN",
]);

export function isWalletCreditOrCashbackNotification(notif: {
  title?: string | null;
  body?: string | null;
  metadata?: unknown;
}): boolean {
  const meta =
    notif?.metadata && typeof notif.metadata === "object"
      ? (notif.metadata as Record<string, unknown>)
      : undefined;

  const txType = typeof meta?.txType === "string" ? meta.txType.toUpperCase() : "";
  if (txType && WALLET_CREDIT_OR_CASHBACK_TX_TYPES.has(txType)) {
    return true;
  }
  if (meta?.source === "APP_RATING") {
    return true;
  }

  const title = String(notif?.title || "").trim();
  const body = String(notif?.body || "").trim();

  return (
    /ci\s*points?\s*(?:credited|earned|added|redeemed|restored)/i.test(title) ||
    /^\s*\+?[\d,]+\s*ci\s*points?\b/i.test(title) ||
    /cashback\s*(?:credited|earned|applied|withdrawal)/i.test(title) ||
    /^\s*₹[\d,.]+\s*(?:cashback|cash\s*applied)\b/i.test(title) ||
    /^cikka\s+(?:mall|pay)\s+(?:ci\s+points|cashback)/i.test(body)
  );
}

export function formatNotificationTimeAgo(date: Date): string {
  const diffSec = Math.floor((Date.now() - date.getTime()) / 1000);
  if (diffSec < 60) return "Just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay === 1) return "Yesterday";
  if (diffDay < 7) return `${diffDay}d ago`;
  return date.toLocaleDateString("en-IN", { month: "short", day: "numeric" });
}

export function formatUserNotification(n: {
  id: string;
  category: string;
  title: string;
  body: string;
  read: boolean;
  metadata: unknown;
  createdAt: Date;
  url?: string | null;
  priority?: string | null;
}): LiveUserNotificationPayload {
  const meta =
    n.metadata && typeof n.metadata === "object"
      ? (n.metadata as Record<string, unknown>)
      : undefined;
  return {
    id: n.id,
    category: n.category,
    type: typeof meta?.type === "string" ? meta.type : undefined,
    title: n.title,
    desc: n.body,
    time: formatNotificationTimeAgo(n.createdAt),
    read: n.read,
    metadata: meta ?? null,
    created_at: n.createdAt.toISOString(),
    createdAt: n.createdAt.toISOString(),
    url: n.url ?? (typeof meta?.url === "string" ? meta.url : null),
    priority: n.priority ?? (typeof meta?.priority === "string" ? meta.priority : null),
  };
}

export async function getUserNotificationPreferences(
  userId: string,
): Promise<UserNotificationPreferences> {
  if (!userId) return { ...DEFAULT_USER_NOTIFICATION_PREFERENCES };
  try {
    const row = await prisma.userNotification.findFirst({
      where: { userId, category: PREFS_SENTINEL_CATEGORY },
      orderBy: { createdAt: "desc" },
    });
    const meta =
      row?.metadata && typeof row.metadata === "object"
        ? (row.metadata as Record<string, unknown>)
        : {};
    return {
      billReminders:
        typeof meta.billReminders === "boolean"
          ? meta.billReminders
          : DEFAULT_USER_NOTIFICATION_PREFERENCES.billReminders,
      mallUpdates:
        typeof meta.mallUpdates === "boolean"
          ? meta.mallUpdates
          : DEFAULT_USER_NOTIFICATION_PREFERENCES.mallUpdates,
      campaignOffers:
        typeof meta.campaignOffers === "boolean"
          ? meta.campaignOffers
          : DEFAULT_USER_NOTIFICATION_PREFERENCES.campaignOffers,
    };
  } catch {
    return { ...DEFAULT_USER_NOTIFICATION_PREFERENCES };
  }
}

export async function saveUserNotificationPreferences(
  userId: string,
  updates: Partial<UserNotificationPreferences>,
): Promise<UserNotificationPreferences> {
  const current = await getUserNotificationPreferences(userId);
  const next: UserNotificationPreferences = {
    billReminders:
      typeof updates.billReminders === "boolean"
        ? updates.billReminders
        : current.billReminders,
    mallUpdates:
      typeof updates.mallUpdates === "boolean"
        ? updates.mallUpdates
        : current.mallUpdates,
    campaignOffers:
      typeof updates.campaignOffers === "boolean"
        ? updates.campaignOffers
        : current.campaignOffers,
  };

  const existing = await prisma.userNotification.findFirst({
    where: { userId, category: PREFS_SENTINEL_CATEGORY },
    orderBy: { createdAt: "desc" },
  });

  if (existing) {
    await prisma.userNotification.update({
      where: { id: existing.id },
      data: { metadata: next as any, read: true },
    });
  } else {
    await prisma.userNotification.create({
      data: {
        userId,
        category: PREFS_SENTINEL_CATEGORY,
        title: "Notification Preferences",
        body: "User notification channel preferences",
        read: true,
        metadata: next as any,
      },
    });
  }

  return next;
}

export function isExcludedUserNotification(notif: {
  category?: string | null;
  title?: string | null;
  body?: string | null;
  metadata?: unknown;
}): boolean {
  if (String(notif.category || "").trim() === PREFS_SENTINEL_CATEGORY) {
    return true;
  }
  // P3 push-only notifications are not shown in the in-app list.
  if ((notif.metadata as Record<string, unknown> | null | undefined)?.pushOnly === true) {
    return true;
  }
  return isWalletCreditOrCashbackNotification(notif);
}

export async function createUserNotificationSafely(
  input: CreateUserNotificationInput,
  client?: PrismaLikeClient,
): Promise<LiveUserNotificationPayload | null> {
  if (!input.userId) return null;
  if (
    isExcludedUserNotification({
      category: input.category,
      title: input.title,
      body: input.body,
      metadata: { ...(input.metadata || {}), screen: input.screen },
    })
  ) {
    return null;
  }

  try {
    const prefs = await getUserNotificationPreferences(input.userId);
    const metaType = String(input.metadata?.type || "").toUpperCase();
    // "Deals & Drops" toggle: Cikka Mall deals, offers & voucher drops (promotional campaigns).
    const isCampaign = Boolean(input.metadata?.isCampaign) || metaType === "MALL_OFFER";
    // "Bill & BBPS Updates" toggle: every bills-category update (due reminders, payment
    // receipts, BBPS settlement status) — matches what the toggle promises in the app.
    if (input.category === "bills" && !prefs.billReminders) {
      return null;
    }
    if (input.category === "orders" && !prefs.mallUpdates) {
      return null;
    }
    if (isCampaign && !prefs.campaignOffers) {
      return null;
    }

    // Admin controls (cikka-notification dashboard): per-category kill switch + template override.
    const settings = await getNotificationSettings();
    const catKey = input.category as keyof typeof settings.categories;
    if (catKey in settings.categories && settings.categories[catKey] === false) {
      return null;
    }
    let title = input.title;
    let body = input.body;
    let screen = input.screen;
    let actionLabel = input.actionLabel;
    if (input.templateKey) {
      const tpl = await resolveTemplate(input.templateKey, input.vars ?? {});
      if (tpl.disabled) return null;
      if (tpl.title) title = tpl.title;
      if (tpl.body) body = tpl.body;
      if (tpl.screen) screen = tpl.screen as NotificationTargetScreen;
      if (tpl.actionLabel) actionLabel = tpl.actionLabel;
    }

    const db = client ?? prisma;
    const metadata = buildNotificationMetadata(
      {
        screen,
        params: input.params,
        actionLabel,
      },
      input.templateKey ? { ...input.metadata, templateKey: input.templateKey } : input.metadata,
    );

    const created = await db.userNotification.create({
      data: {
        userId: input.userId,
        category: input.category,
        title,
        body,
        metadata: metadata as any,
      },
    });

    const formatted = formatUserNotification(created);
    emitUserNotification(input.userId, formatted);
    void dispatchExpoPushForNotification(input.userId, formatted);
    return formatted;
  } catch (err) {
    console.warn("[UserNotification] Non-fatal notification write error:", err);
    return null;
  }
}
