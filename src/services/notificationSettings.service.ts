import { prisma } from "../config/prisma";

export interface NotificationSettings {
  pushEnabled: boolean;
  /** Max % of all users that admin campaigns may reach per day (1-100). */
  dailyReachCapPercent: number;
  /** Max promotional (campaign) notifications a single user receives per day. */
  perUserDailyPromoCap: number;
  /** IST window during which OS push is suppressed (in-app notifications still land). */
  quietHours: { enabled: boolean; start: string; end: string };
  categories: { orders: boolean; bills: boolean; rewards: boolean; deals: boolean; system: boolean };
}

export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettings = {
  pushEnabled: true,
  dailyReachCapPercent: 50,
  perUserDailyPromoCap: 2,
  quietHours: { enabled: true, start: "22:00", end: "08:00" },
  categories: { orders: true, bills: true, rewards: true, deals: true, system: true },
};

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const TTL_MS = 15_000;
let cache: { at: number; value: NotificationSettings } | null = null;

export function invalidateSettingsCache(): void {
  cache = null;
}

function merge(base: NotificationSettings, patch: any): NotificationSettings {
  const p = patch && typeof patch === "object" ? patch : {};
  const num = (x: unknown, fallback: number, min: number, max: number) => {
    const n = Number(x);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
  };
  const q = p.quietHours && typeof p.quietHours === "object" ? p.quietHours : {};
  const c = p.categories && typeof p.categories === "object" ? p.categories : {};
  const bool = (x: unknown, fallback: boolean) => (typeof x === "boolean" ? x : fallback);
  return {
    pushEnabled: bool(p.pushEnabled, base.pushEnabled),
    dailyReachCapPercent: num(p.dailyReachCapPercent, base.dailyReachCapPercent, 1, 100),
    perUserDailyPromoCap: num(p.perUserDailyPromoCap, base.perUserDailyPromoCap, 0, 100),
    quietHours: {
      enabled: bool(q.enabled, base.quietHours.enabled),
      start: typeof q.start === "string" && HHMM.test(q.start) ? q.start : base.quietHours.start,
      end: typeof q.end === "string" && HHMM.test(q.end) ? q.end : base.quietHours.end,
    },
    categories: {
      orders: bool(c.orders, base.categories.orders),
      bills: bool(c.bills, base.categories.bills),
      rewards: bool(c.rewards, base.categories.rewards),
      deals: bool(c.deals, base.categories.deals),
      system: bool(c.system, base.categories.system),
    },
  };
}

export async function getNotificationSettings(): Promise<NotificationSettings> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.value;
  try {
    const row = await prisma.notificationConfig.findUnique({ where: { id: 1 } });
    const value = merge(DEFAULT_NOTIFICATION_SETTINGS, row?.data);
    cache = { at: Date.now(), value };
    return value;
  } catch {
    return DEFAULT_NOTIFICATION_SETTINGS;
  }
}

export async function getSettingsRow() {
  return prisma.notificationConfig.findUnique({ where: { id: 1 } });
}

export async function saveNotificationSettings(patch: unknown, updatedBy: string | null): Promise<NotificationSettings> {
  const current = await getNotificationSettings();
  const next = merge(current, patch);
  await prisma.notificationConfig.upsert({
    where: { id: 1 },
    create: { id: 1, data: next as any, updatedBy },
    update: { data: next as any, updatedBy },
  });
  invalidateSettingsCache();
  return next;
}

/** True when `now` (IST) falls inside the quiet-hours window (handles windows that cross midnight). */
export function isInQuietHours(s: NotificationSettings, now: Date = new Date()): boolean {
  if (!s.quietHours.enabled) return false;
  const ist = new Date(now.getTime() + 5.5 * 3600_000);
  const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const toMin = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  const start = toMin(s.quietHours.start);
  const end = toMin(s.quietHours.end);
  if (start === end) return false;
  return start < end ? mins >= start && mins < end : mins >= start || mins < end;
}
