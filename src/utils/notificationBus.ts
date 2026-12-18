import { EventEmitter } from "events";

export interface LiveUserNotificationPayload {
  id: string;
  category: string;
  type?: string;
  title: string;
  desc: string;
  time: string;
  read: boolean;
  metadata?: Record<string, unknown> | null;
  created_at: string;
  createdAt?: string;
  /** Notification engine: cikka:// deep link and tier (P0..P3). */
  url?: string | null;
  priority?: string | null;
}

const bus = new EventEmitter();
bus.setMaxListeners(0);

function channelForUser(userId: string): string {
  return `user:${userId}`;
}

export function emitUserNotification(
  userId: string,
  payload: LiveUserNotificationPayload,
): void {
  if (!userId) return;
  bus.emit(channelForUser(userId), payload);
}

export function subscribeUserNotifications(
  userId: string,
  listener: (payload: LiveUserNotificationPayload) => void,
): () => void {
  const channel = channelForUser(userId);
  bus.on(channel, listener);
  return () => {
    bus.off(channel, listener);
  };
}
