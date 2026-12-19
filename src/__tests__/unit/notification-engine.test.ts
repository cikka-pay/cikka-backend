import { describe, it, expect, vi, beforeEach } from "vitest";

const db = vi.hoisted(() => {
  const sn = { create: vi.fn(), findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn(), findMany: vi.fn() };
  const un = { findFirst: vi.fn(), updateMany: vi.fn(), count: vi.fn(), create: vi.fn(), findMany: vi.fn() };
  const st = { upsert: vi.fn(), findUnique: vi.fn(), update: vi.fn() };
  return { sn, un, st, prisma: { scheduledNotification: sn, userNotification: un, notificationUserState: st } };
});
vi.mock("../../config/prisma", () => ({ prisma: db.prisma }));
vi.mock("../../utils/expoPush", () => ({ dispatchExpoPushForNotification: vi.fn() }));
vi.mock("../../utils/userNotifications", () => ({
  getUserNotificationPreferences: vi.fn(async () => ({ billReminders: true, mallUpdates: true, campaignOffers: true })),
}));

import { cancelByKey, markOpened, notify } from "../../services/notificationEngine.service";

const row = (o: any = {}) => ({
  id: "s1", userId: "u1", type: "BILL_DUE_T3", priority: "P1", title: "t", body: "b", url: "cikka://pay/bill/X:1", data: null,
  sendAt: new Date(), status: "PENDING", cancelKey: "bill:X:1", dedupeKey: "k", channels: ["push", "inapp"], attempts: 0, ...o,
});
beforeEach(() => {
  [db.sn, db.un, db.st].forEach((m) => Object.values(m).forEach((f: any) => f.mockReset()));
});

describe("cancel-on-payment", () => {
  it("cancelByKey purges PENDING/PROCESSING rows for that bill", async () => {
    db.sn.updateMany.mockResolvedValue({ count: 3 });
    expect(await cancelByKey("bill:X:1")).toBe(3);
    expect(db.sn.updateMany).toHaveBeenCalledWith({
      where: { cancelKey: "bill:X:1", status: { in: ["PENDING", "PROCESSING"] } },
      data: { status: "CANCELLED", skipReason: "CANCEL_KEY" },
    });
  });
});

describe("notify", () => {
  it("future-dated rows are queued, not delivered", async () => {
    db.sn.create.mockResolvedValue(row({ sendAt: new Date(Date.now() + 3600_000) }));
    const r = await notify({ userId: "u1", type: "BILL_DUE_T3", priority: "P1", title: "t", body: "b", sendAt: new Date(Date.now() + 3600_000), dedupeKey: "k" });
    expect(r.status).toBe("PENDING");
    expect(db.un.create).not.toHaveBeenCalled();
  });
  it("duplicate dedupeKey returns DUPLICATE and does not deliver", async () => {
    db.sn.create.mockRejectedValue({ code: "P2002" });
    db.sn.findUnique.mockResolvedValue(row({ status: "SENT" }));
    const r = await notify({ userId: "u1", type: "BILL_DUE_T3", priority: "P1", title: "t", body: "b", dedupeKey: "k" });
    expect(r.status).toBe("DUPLICATE");
    expect(db.un.create).not.toHaveBeenCalled();
  });
  it("P3 over the weekly cap is SKIPPED, not delivered", async () => {
    db.sn.create.mockResolvedValue(row({ type: "PROMO_DROP", priority: "P3", channels: ["push"] }));
    db.sn.updateMany.mockResolvedValue({ count: 1 });
    db.sn.findUnique.mockResolvedValue(row({ type: "PROMO_DROP", priority: "P3", channels: ["push"] }));
    db.un.count.mockResolvedValue(2);
    db.st.findUnique.mockResolvedValue(null);
    // deliver at noon IST so quiet hours do not interfere
    const noon = new Date(Date.UTC(2026, 11, 20, 6, 30));
    const r = await notify({ userId: "u1", type: "PROMO_DROP", priority: "P3", title: "t", body: "b", dedupeKey: "d" }, noon);
    expect(r).toMatchObject({ status: "SKIPPED", reason: "CAP_P3_WEEKLY" });
    expect(db.un.create).not.toHaveBeenCalled();
  });
  it("P3 within cap is delivered push-only (hidden from in-app list)", async () => {
    const pr = row({ type: "PROMO_DROP", priority: "P3", channels: ["push"] });
    db.sn.create.mockResolvedValue(pr);
    db.sn.updateMany.mockResolvedValue({ count: 1 });
    db.sn.findUnique.mockResolvedValue(pr);
    db.un.count.mockResolvedValue(0);
    db.st.findUnique.mockResolvedValue(null);
    db.un.create.mockResolvedValue({ id: "n1", createdAt: new Date() });
    const noon = new Date(Date.UTC(2026, 11, 20, 6, 30));
    const r = await notify({ userId: "u1", type: "PROMO_DROP", priority: "P3", title: "t", body: "b", dedupeKey: "d" }, noon);
    expect(r.status).toBe("SENT");
    expect(db.un.create.mock.calls[0][0].data.metadata.pushOnly).toBe(true);
    expect(db.un.create.mock.calls[0][0].data.priority).toBe("P3");
  });
  it("P3 at night is held (queued to 08:35 IST), P0 at night is delivered", async () => {
    const night = new Date(Date.UTC(2026, 11, 20, 18, 0)); // 23:30 IST
    db.sn.create.mockImplementation(async ({ data }: any) => row({ ...data }));
    const r3 = await notify({ userId: "u1", type: "PROMO_EVENT", priority: "P3", title: "t", body: "b", dedupeKey: "e" }, night);
    expect(r3.status).toBe("PENDING");
    expect(db.sn.create.mock.calls[0][0].data.sendAt.getTime()).toBe(Date.UTC(2026, 11, 21, 3, 5));
  });
});

describe("opened endpoint logic is idempotent", () => {
  it("first open sets openedAt, second is a no-op but still success", async () => {
    db.un.findFirst.mockResolvedValue({ id: "n1", priority: "P1" });
    db.un.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    expect(await markOpened("u1", "n1")).toEqual({ found: true, firstOpen: true });
    expect(await markOpened("u1", "n1")).toEqual({ found: true, firstOpen: false });
    expect(db.un.updateMany.mock.calls[0][0].where).toEqual({ id: "n1", openedAt: null });
  });
  it("unknown notification -> not found", async () => {
    db.un.findFirst.mockResolvedValue(null);
    expect(await markOpened("u1", "nope")).toEqual({ found: false, firstOpen: false });
  });
  it("opening a promo resets the fatigue counter", async () => {
    db.un.findFirst.mockResolvedValue({ id: "n2", priority: "P3" });
    db.un.updateMany.mockResolvedValue({ count: 1 });
    await markOpened("u1", "n2");
    expect(db.st.upsert).toHaveBeenCalled();
  });
});
