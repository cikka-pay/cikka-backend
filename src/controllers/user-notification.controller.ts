import { Request, Response } from "express";
import { asyncHandler } from "../utils/asyncHandler";
import { prisma } from "../config/prisma";
import {
  createUserNotificationSafely,
  formatUserNotification,
  getUserNotificationPreferences,
  isExcludedUserNotification,
  PREFS_SENTINEL_CATEGORY,
  saveUserNotificationPreferences,
  type NotificationTargetScreen,
} from "../utils/userNotifications";
import { subscribeUserNotifications } from "../utils/notificationBus";
import { isValidExpoPushToken } from "../utils/expoPush";
import { markOpened, recordAppOpen } from "../services/notificationEngine.service";
import { broadcastDrop, broadcastEvent } from "../services/notificationTriggers.service";

export const getUserNotifications = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) {
    res.status(401).json({ success: false, error: "Authentication required" });
    return;
  }

  const limit = Math.min(Number(req.query.limit) || 20, 50);
  const category = req.query.category as string | undefined;

  const whereClause: any = {
    userId,
    category:
      category && category !== "all"
        ? category
        : { not: PREFS_SENTINEL_CATEGORY },
  };

  const allMatching = await prisma.userNotification.findMany({
    where: whereClause,
    orderBy: { createdAt: "desc" },
    take: Math.max(limit * 4, 100),
  });

  const visibleNotifications = allMatching.filter(
    (n) => !isExcludedUserNotification(n),
  );
  const unreadCount = visibleNotifications.filter((n) => !n.read).length;
  const notifications = visibleNotifications.slice(0, limit);

  const formatted = notifications.map(formatUserNotification);

  res.status(200).json({
    success: true,
    data: formatted,
    meta: {
      unreadCount,
    },
  });
});

export const getUserNotificationPreferencesHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const userId = req.user?.id;
    if (!userId) {
      res.status(401).json({ success: false, error: "Authentication required" });
      return;
    }

    const preferences = await getUserNotificationPreferences(userId);
    res.status(200).json({
      success: true,
      data: preferences,
    });
  },
);

export const updateUserNotificationPreferencesHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const userId = req.user?.id;
    if (!userId) {
      res.status(401).json({ success: false, error: "Authentication required" });
      return;
    }

    const { billReminders, mallUpdates, campaignOffers } = req.body || {};
    const preferences = await saveUserNotificationPreferences(userId, {
      billReminders,
      mallUpdates,
      campaignOffers,
    });

    res.status(200).json({
      success: true,
      data: preferences,
    });
  },
);

export const streamUserNotifications = (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) {
    res.status(401).json({ success: false, error: "Authentication required" });
    return;
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();

  res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);

  const unsubscribe = subscribeUserNotifications(userId, (payload) => {
    res.write(`event: notification\ndata: ${JSON.stringify(payload)}\n\n`);
  });

  const heartbeat = setInterval(() => {
    res.write(`: ping\n\n`);
  }, 25000);

  req.on("close", () => {
    clearInterval(heartbeat);
    unsubscribe();
    res.end();
  });
};

export const markUserNotificationAsRead = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) {
    res.status(401).json({ success: false, error: "Authentication required" });
    return;
  }

  const { id } = req.params;

  const notification = await prisma.userNotification.findFirst({
    where: { id, userId },
  });

  if (!notification) {
    res.status(404).json({ success: false, error: "Notification not found" });
    return;
  }

  const updated = await prisma.userNotification.update({
    where: { id },
    data: { read: true, readAt: new Date() },
  });

  res.status(200).json({
    success: true,
    data: updated,
  });
});

export const markAllUserNotificationsAsRead = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) {
    res.status(401).json({ success: false, error: "Authentication required" });
    return;
  }

  const result = await prisma.userNotification.updateMany({
    where: { userId, read: false, category: { not: PREFS_SENTINEL_CATEGORY } },
    data: { read: true, readAt: new Date() },
  });

  res.status(200).json({
    success: true,
    count: result.count,
  });
});

export const deleteUserNotification = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) {
    res.status(401).json({ success: false, error: "Authentication required" });
    return;
  }

  const { id } = req.params;

  await prisma.userNotification.deleteMany({
    where: { id, userId },
  });

  res.status(200).json({
    success: true,
    message: "Notification removed",
  });
});

interface SyncCardInput {
  id?: string;
  bankName?: string;
  name?: string;
  last4?: string;
  dueAmount?: string;
  dueDate?: string;
  dueDay?: number;
  dueMonthIdx?: number;
  dueYear?: number;
  dueText?: string;
}

export const syncCardDueRemindersHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const userId = req.user?.id;
    if (!userId) {
      res.status(401).json({ success: false, error: "Authentication required" });
      return;
    }

    // Due reminders now come from the server cron (notificationTriggers.scheduleBillNotifications).
    // Creating BILL_DUE rows here too would duplicate them, so this legacy endpoint is a no-op.
    if (process.env.LEGACY_CARD_REMINDER_SYNC !== "true") {
      res.status(200).json({ success: true, created: 0, disabled: true });
      return;
    }
    const cards: SyncCardInput[] = Array.isArray(req.body?.cards) ? req.body.cards : [];
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    let createdCount = 0;

    // Load recent BILL_DUE notifications (last 14 days) to prevent duplicate cycle reminders
    const recentBills = await prisma.userNotification.findMany({
      where: {
        userId,
        category: "bills",
        createdAt: { gte: new Date(Date.now() - 14 * 24 * 60 * 60 * 1000) },
      },
      select: { id: true, metadata: true },
    });

    const existingCycleKeys = new Set<string>();
    for (const row of recentBills) {
      const m =
        row.metadata && typeof row.metadata === "object"
          ? (row.metadata as Record<string, unknown>)
          : null;
      if (m?.cycleKey) existingCycleKeys.add(String(m.cycleKey));
    }

    for (const card of cards) {
      const cleanLast4 = String(card.last4 || "").replace(/\D/g, "").slice(-4);
      const bankLabel = String(card.bankName || card.name || "Credit Card").trim();
      const rawAmt = Number(String(card.dueAmount || "0").replace(/[^0-9.]/g, "")) || 0;
      if (!bankLabel || rawAmt <= 0) continue;

      let diffDays: number | null = null;
      if (
        typeof card.dueYear === "number" &&
        typeof card.dueMonthIdx === "number" &&
        typeof card.dueDay === "number"
      ) {
        const dueDt = new Date(card.dueYear, card.dueMonthIdx, card.dueDay);
        diffDays = Math.round((dueDt.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));
      } else if (card.dueText) {
        const m = String(card.dueText).match(/(\d+)/);
        if (m) diffDays = parseInt(m[1], 10);
      }

      // Only remind if due within 7 days or overdue (up to 7 days)
      if (diffDays === null || diffDays > 7 || diffDays < -7) continue;

      const cycleKey = `${card.id || `${bankLabel}_${cleanLast4}`}:${card.dueDate || diffDays}`;
      if (existingCycleKeys.has(cycleKey)) continue;

      const formattedAmount = `₹${rawAmt.toLocaleString("en-IN", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })}`;
      const dueSuffix = card.dueDate ? ` (${card.dueDate})` : "";
      const duePhrase =
        diffDays < 0
          ? `was due ${Math.abs(diffDays)} day${Math.abs(diffDays) === 1 ? "" : "s"} ago`
          : diffDays === 0
            ? "is due today"
            : diffDays === 1
              ? "is due tomorrow"
              : `is due in ${diffDays} days`;

      const title = cleanLast4
        ? `${bankLabel} •••• ${cleanLast4} Due`
        : `${bankLabel} Credit Card Due`;

      const created = await createUserNotificationSafely({
        userId,
        category: "bills",
        templateKey: "BILL_DUE",
        vars: { cardLabel: title, amount: formattedAmount, duePhrase, dueSuffix },
        title,
        body: `${formattedAmount} ${duePhrase}${dueSuffix}. Tap to settle on time.`,
        screen: "pay" as NotificationTargetScreen,
        params: {
          cardId: card.id,
          last4: cleanLast4,
        },
        actionLabel: "Pay Bill Now",
        metadata: {
          type: "BILL_DUE",
          cardType: "credit_card",
          cardId: card.id,
          bank: bankLabel.toLowerCase(),
          last4: cleanLast4,
          billAmount: rawAmt,
          dueDate: card.dueDate || "",
          cycleKey,
        },
      });

      if (created) {
        existingCycleKeys.add(cycleKey);
        createdCount += 1;
      }
    }

    res.status(200).json({
      success: true,
      created: createdCount,
    });
  },
);

export const broadcastUserNotificationHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const {
      title,
      body,
      category = "rewards",
      screen = "mall",
      params,
      actionLabel,
      productId,
      brand,
      imageUrl,
      userIds,
    } = req.body || {};

    if (!title || !body) {
      res.status(400).json({
        success: false,
        error: "title and body are required",
      });
      return;
    }

    const targets =
      Array.isArray(userIds) && userIds.length > 0
        ? await prisma.user.findMany({
            where: { id: { in: userIds.map(String) } },
            select: { id: true },
          })
        : await prisma.user.findMany({
            select: { id: true },
            take: 500,
          });

    let sent = 0;
    for (const u of targets) {
      const created = await createUserNotificationSafely({
        userId: u.id,
        category: String(category),
        title: String(title),
        body: String(body),
        screen: screen as NotificationTargetScreen,
        params: params && typeof params === "object" ? params : undefined,
        actionLabel: actionLabel ? String(actionLabel) : "View Offer",
        metadata: {
          type: "MALL_OFFER",
          isCampaign: true,
          ...(productId ? { productId: String(productId) } : {}),
          ...(brand ? { brand: String(brand) } : {}),
          ...(imageUrl ? { imageUrl: String(imageUrl) } : {}),
        },
      });
      if (created) sent += 1;
    }

    res.status(201).json({
      success: true,
      sent,
      totalTargets: targets.length,
    });
  },
);

export const registerUserPushTokenHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const userId = req.user?.id;
    if (!userId) {
      res.status(401).json({ success: false, error: "Unauthorized" });
      return;
    }

    const token = String(req.body?.token || "").trim();
    const platform = String(req.body?.platform || "android").toLowerCase();
    const deviceId = req.body?.deviceId ? String(req.body.deviceId) : null;

    if (!isValidExpoPushToken(token)) {
      res.status(400).json({
        success: false,
        error: "Valid Expo push token is required",
      });
      return;
    }

    await prisma.userPushToken.upsert({
      where: { token },
      update: { userId, platform, deviceId },
      create: { userId, token, platform, deviceId },
    });
    void recordAppOpen(userId);

    res.status(200).json({ success: true });
  },
);

export const unregisterUserPushTokenHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const userId = req.user?.id;
    if (!userId) {
      res.status(401).json({ success: false, error: "Unauthorized" });
      return;
    }

    const token = String(req.body?.token || req.query?.token || "").trim();
    if (token) {
      await prisma.userPushToken.deleteMany({
        where: { userId, token },
      });
    }

    res.status(200).json({ success: true });
  },
);

/** POST /api/user-notifications/:id/opened — app calls this when a notification is tapped. Idempotent. */
export const markUserNotificationOpened = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) {
    res.status(401).json({ success: false, error: "Authentication required" });
    return;
  }
  const r = await markOpened(userId, String(req.params.id));
  if (!r.found) {
    res.status(404).json({ success: false, error: "Notification not found" });
    return;
  }
  res.status(200).json({ success: true, firstOpen: r.firstOpen });
});

/** POST /api/user-notifications/app-open — lightweight app-open ping (ends the promo fatigue throttle). */
export const recordAppOpenHandler = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) {
    res.status(401).json({ success: false, error: "Authentication required" });
    return;
  }
  await recordAppOpen(userId);
  res.status(200).json({ success: true });
});

/** GET /api/user-notifications/bill/:billId — resolves cikka://pay/bill/{billId}. billId = cardKey (billerId:last4) or CardBillCache id. */
export const resolveBillLink = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) {
    res.status(401).json({ success: false, error: "Authentication required" });
    return;
  }
  const key = decodeURIComponent(String(req.params.billId));
  const row = await prisma.cardBillCache.findFirst({ where: { userId, OR: [{ cardKey: key }, { id: key }] } });
  if (!row) {
    res.status(404).json({ success: false, error: "Bill not found" });
    return;
  }
  const { toCardBill, dueDaysLeft, computePrimaryCardKey } = await import("../services/cardBillCache.service");
  const primary = await computePrimaryCardKey(userId);
  res.status(200).json({
    success: true,
    data: { cardKey: row.cardKey, cardId: row.cardId, billerId: row.billerId, last4: row.last4, bill: toCardBill(row), dueDaysLeft: dueDaysLeft(row.dueDate, new Date()), isPrimary: row.cardKey === primary },
  });
});

/** Admin: POST /api/admin/user-notifications/drop  { brand, product, productId, userIds? } (P3, caps + quiet hours apply). */
export const adminBroadcastDropHandler = asyncHandler(async (req: Request, res: Response) => {
  const { brand, product, productId, userIds } = req.body || {};
  if (!brand || !product || !productId) {
    res.status(400).json({ success: false, error: "brand, product and productId are required" });
    return;
  }
  const r = await broadcastDrop({ brand: String(brand), product: String(product), productId: String(productId), userIds: Array.isArray(userIds) ? userIds.map(String) : undefined });
  res.status(202).json({ success: true, ...r });
});

/** Admin: POST /api/admin/user-notifications/event  { name, eventId, userIds? } (P3). */
export const adminBroadcastEventHandler = asyncHandler(async (req: Request, res: Response) => {
  const { name, eventId, userIds } = req.body || {};
  if (!name || !eventId) {
    res.status(400).json({ success: false, error: "name and eventId are required" });
    return;
  }
  const r = await broadcastEvent({ name: String(name), eventId: String(eventId), userIds: Array.isArray(userIds) ? userIds.map(String) : undefined });
  res.status(202).json({ success: true, ...r });
});
