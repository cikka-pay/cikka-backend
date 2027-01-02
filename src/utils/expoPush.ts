import { prisma } from "../config/prisma";
import type { LiveUserNotificationPayload } from "./notificationBus";
import { getNotificationSettings, isInQuietHours } from "../services/notificationSettings.service";

const EXPO_PUSH_ENDPOINT = "https://exp.host/--/api/v2/push/send";

export function isValidExpoPushToken(token: string): boolean {
  const trimmed = String(token || "").trim();
  return (
    (trimmed.startsWith("ExponentPushToken[") || trimmed.startsWith("ExpoPushToken[")) &&
    trimmed.endsWith("]")
  );
}

export function resolveAndroidChannelId(category?: string | null, priority?: string | null): string {
  if (priority === "P2" || priority === "P3") return "promotions";
  const norm = String(category || "").toLowerCase();
  if (norm === "orders") return "orders";
  if (norm === "bills") return "bills";
  if (norm === "rewards" || norm === "deals") return "deals";
  return "default";
}

/**
 * Dispatches real-time OS push notifications via Expo Push Service (FCM / APNs)
 * to all registered devices for `userId`. Safe to fire-and-forget.
 */
export async function dispatchExpoPushForNotification(
  userId: string,
  notification: LiveUserNotificationPayload,
): Promise<void> {
  if (!userId) return;

  try {
    // Admin settings (cikka-notification): global push switch + quiet hours. In-app notifications are unaffected.
    const settings = await getNotificationSettings();
    if (!settings.pushEnabled) return;
    // Quiet hours only hold back promotional pushes — payment / order / bill alerts must still get through.
    const m = (notification.metadata || {}) as Record<string, unknown>;
    const promo = m.isCampaign === true || m.priority === "P2" || m.priority === "P3" || notification.category === "deals";
    if (promo && isInQuietHours(settings)) return;

    const rows = await prisma.userPushToken.findMany({
      where: { userId },
      select: { token: true },
    });

    const tokens = rows.map((r) => r.token).filter(isValidExpoPushToken);
    if (tokens.length === 0) return;

    const meta = (notification.metadata || {}) as Record<string, unknown>;
    const channelId = resolveAndroidChannelId(notification.category, typeof meta.priority === "string" ? meta.priority : null);
    const imageUrl =
      typeof meta.imageUrl === "string" && /^https?:\/\//i.test(meta.imageUrl)
        ? meta.imageUrl
        : undefined;

    const messages = tokens.map((to) => ({
      to,
      sound: "default",
      title: notification.title,
      body: notification.desc,
      priority: "high",
      channelId,
      ...(imageUrl ? { mutableContent: true, richContent: { image: imageUrl } } : {}),
      data: {
        notificationId: notification.id,
        category: notification.category,
        url: meta.url || undefined,
        priority: meta.priority || undefined,
        screen: meta.screen || "notifications",
        params: meta.params || undefined,
        ...(imageUrl ? { imageUrl } : {}),
      },
    }));

    // Expo Push API accepts up to 100 messages per request
    for (let i = 0; i < messages.length; i += 100) {
      const chunk = messages.slice(i, i + 100);
      const response = await fetch(EXPO_PUSH_ENDPOINT, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Accept-Encoding": "gzip, deflate",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(chunk),
      });

      if (!response.ok) {
        const text = await response.text().catch(() => "");
        console.warn(`[ExpoPush] HTTP ${response.status}: ${text}`);
        continue;
      }

      const json = (await response.json().catch(() => null)) as {
        data?: Array<{ status?: string; details?: { error?: string } }>;
      } | null;

      if (Array.isArray(json?.data)) {
        const staleTokens: string[] = [];
        json.data.forEach((ticket, idx) => {
          if (ticket?.status === "error") {
            if (ticket?.details?.error === "DeviceNotRegistered") {
              const stale = chunk[idx]?.to;
              if (stale) staleTokens.push(stale);
            } else {
              console.warn("[ExpoPush] Ticket error:", ticket?.details?.error || ticket);
            }
          }
        });
        if (staleTokens.length > 0) {
          await prisma.userPushToken
            .deleteMany({ where: { token: { in: staleTokens } } })
            .catch(() => {});
        }
      }
    }
  } catch (err) {
    console.warn("[ExpoPush] Non-fatal push dispatch error:", err);
  }
}
