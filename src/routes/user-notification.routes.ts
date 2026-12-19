import { NextFunction, Request, Response, Router } from "express";
import { requireUserAuth } from "../middleware/auth.middleware";
import {
  getUserNotifications,
  getUserNotificationPreferencesHandler,
  updateUserNotificationPreferencesHandler,
  streamUserNotifications,
  syncCardDueRemindersHandler,
  markUserNotificationAsRead,
  markAllUserNotificationsAsRead,
  deleteUserNotification,
  registerUserPushTokenHandler,
  unregisterUserPushTokenHandler,
  markUserNotificationOpened,
  recordAppOpenHandler,
  resolveBillLink,
} from "../controllers/user-notification.controller";

const router = Router();

// Allow ?token= query param on SSE stream (for EventSource clients without custom headers)
router.use((req: Request, _res: Response, next: NextFunction) => {
  if (req.path === "/stream" && !req.headers.authorization && typeof req.query.token === "string" && req.query.token.trim()) {
    req.headers.authorization = `Bearer ${req.query.token.trim()}`;
  }
  next();
});

router.use(requireUserAuth);

// GET /api/user-notifications — list notifications with unread count
router.get("/", getUserNotifications);

// GET /api/user-notifications/stream — real-time Server-Sent Events stream
router.get("/stream", streamUserNotifications);

// GET & PATCH /api/user-notifications/preferences — notification channel preferences
router.get("/preferences", getUserNotificationPreferencesHandler);
router.patch("/preferences", updateUserNotificationPreferencesHandler);

// POST /api/user-notifications/sync-card-reminders — generate real BILL_DUE reminders from user cards
router.post("/sync-card-reminders", syncCardDueRemindersHandler);

// POST /api/user-notifications/read-all — mark all as read
router.post("/read-all", markAllUserNotificationsAsRead);

// PATCH /api/user-notifications/:id/read — mark single notification as read
router.patch("/:id/read", markUserNotificationAsRead);

// POST & DELETE /api/user-notifications/push-token — register/remove device Expo push token
router.post("/push-token", registerUserPushTokenHandler);
router.delete("/push-token", unregisterUserPushTokenHandler);

router.post("/app-open", recordAppOpenHandler);
router.get("/bill/:billId", resolveBillLink);
// POST /api/user-notifications/:id/opened — notification tapped (idempotent)
router.post("/:id/opened", markUserNotificationOpened);

// DELETE /api/user-notifications/:id — delete notification
router.delete("/:id", deleteUserNotification);

export default router;
