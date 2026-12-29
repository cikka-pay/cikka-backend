import { EventEmitter } from "events";

export interface SupportMessagePayload {
  id: string;
  senderType: string;
  senderId?: string | null;
  senderName?: string | null;
  body: string;
  createdAt: string;
}

export interface SupportRealtimeEvent {
  type: "ticket_created" | "ticket_reply" | "ticket_status";
  ticketId: string;
  ticketNumber?: string;
  userId: string;
  status: string;
  updatedAt: string;
  message?: SupportMessagePayload;
}

const bus = new EventEmitter();
bus.setMaxListeners(0);

const PANEL_CHANNEL = "support:panel";
const userChannel = (userId: string) => `user:${userId}`;

export function emitSupportEvent(event: SupportRealtimeEvent): void {
  if (event.userId) {
    bus.emit(userChannel(event.userId), event);
  }
  bus.emit(PANEL_CHANNEL, event);
}

export function subscribeUserSupportEvents(
  userId: string,
  listener: (event: SupportRealtimeEvent) => void,
): () => void {
  const ch = userChannel(userId);
  bus.on(ch, listener);
  return () => bus.off(ch, listener);
}

export function subscribePanelSupportEvents(
  listener: (event: SupportRealtimeEvent) => void,
): () => void {
  bus.on(PANEL_CHANNEL, listener);
  return () => bus.off(PANEL_CHANNEL, listener);
}

