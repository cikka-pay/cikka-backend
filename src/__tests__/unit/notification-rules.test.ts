import { describe, it, expect } from "vitest";
import {
  applyQuietHours, computeDueSchedule, dueReminderCopy, evaluateCaps, goldenHourEndCopy, goldenHourStartAt,
  goldenHourStartCopy, isQuietHour, istInstant, links, copy, fmtRupees,
} from "../../services/notificationRules";

const ist = (y: number, m: number, d: number, hh: number, mm = 0) => istInstant(y, m - 1, d, hh, mm);

describe("IST + quiet hours", () => {
  it("quiet window is 22:00-08:30 IST", () => {
    expect(isQuietHour(ist(2026, 12, 20, 22, 0))).toBe(true);
    expect(isQuietHour(ist(2026, 12, 20, 3, 0))).toBe(true);
    expect(isQuietHour(ist(2026, 12, 20, 8, 29))).toBe(true);
    expect(isQuietHour(ist(2026, 12, 20, 8, 30))).toBe(false);
    expect(isQuietHour(ist(2026, 12, 20, 21, 59))).toBe(false);
  });
  it("P2/P3 held until 08:35 IST; P0/P1 never moved", () => {
    const night = ist(2026, 12, 20, 23, 15);
    expect(applyQuietHours("P3", night).getTime()).toBe(ist(2026, 12, 21, 8, 35).getTime());
    expect(applyQuietHours("P2", ist(2026, 12, 21, 2, 0)).getTime()).toBe(ist(2026, 12, 21, 8, 35).getTime());
    expect(applyQuietHours("P0", night)).toBe(night);
    expect(applyQuietHours("P1", night)).toBe(night);
    const day = ist(2026, 12, 20, 12, 0);
    expect(applyQuietHours("P3", day)).toBe(day);
  });
  it("Golden Hour start overnight moves to 09:00 IST", () => {
    expect(goldenHourStartAt(ist(2026, 12, 20, 5, 30)).getTime()).toBe(ist(2026, 12, 20, 9, 0).getTime());
    expect(goldenHourStartAt(ist(2026, 12, 20, 23, 0)).getTime()).toBe(ist(2026, 12, 21, 9, 0).getTime());
    const noon = ist(2026, 12, 20, 12, 0);
    expect(goldenHourStartAt(noon)).toBe(noon);
  });
});

describe("due-date schedule", () => {
  const due = new Date(Date.UTC(2026, 11, 24)); // 24 Dec
  it("fresh bill 11 days out schedules every stage in IST", () => {
    const s = computeDueSchedule(due, ist(2026, 12, 12, 8, 0));
    expect(s.map((x) => x.stage)).toEqual(["T10", "T7", "T3", "T1", "T0_AM", "T0_PM"]);
    expect(s[0].sendAt.getTime()).toBe(ist(2026, 12, 14, 9, 30).getTime());
    expect(s[3].sendAt.getTime()).toBe(ist(2026, 12, 23, 9, 30).getTime());
    expect(s[5].sendAt.getTime()).toBe(ist(2026, 12, 24, 18, 0).getTime());
  });
  it("past stages are dropped", () => {
    const s = computeDueSchedule(due, ist(2026, 12, 22, 12, 0));
    expect(s.map((x) => x.stage)).toEqual(["T1", "T0_AM", "T0_PM"]);
  });
  it("a stage missed earlier the same IST day is sent right away", () => {
    const now = ist(2026, 12, 14, 11, 0);
    const s = computeDueSchedule(due, now);
    expect(s[0].stage).toBe("T10");
    expect(s[0].sendAt.getTime()).toBeLessThanOrEqual(now.getTime() + 60_000);
  });
  it("T-0 evening is dropped after 18:00", () => {
    expect(computeDueSchedule(due, ist(2026, 12, 24, 19, 0))).toEqual([]);
  });
  it("copy matches spec", () => {
    const x = { bank: "HDFC Bank", amount: 12500, dueDate: due };
    expect(dueReminderCopy("T10", x)).toBe("Your HDFC Bank bill of ₹12,500 is generated. Due in 10 days (24 Dec)—plan your payment early on Cikka Pay.");
    expect(dueReminderCopy("T0_AM", x)).toContain("DUE TODAY");
    expect(dueReminderCopy("T1", x)).toContain("🚨 Tomorrow is the last date for HDFC Bank (₹12,500)");
  });
});

describe("caps", () => {
  const base = { sameTierLast7d: 0, promosLast7d: 0, consecutiveIgnored: 0 };
  it("P3 max 2/week, P2 max 3/week", () => {
    expect(evaluateCaps({ ...base, priority: "P3", sameTierLast7d: 1 }).allow).toBe(true);
    expect(evaluateCaps({ ...base, priority: "P3", sameTierLast7d: 2 }).allow).toBe(false);
    expect(evaluateCaps({ ...base, priority: "P2", sameTierLast7d: 2 }).allow).toBe(true);
    expect(evaluateCaps({ ...base, priority: "P2", sameTierLast7d: 3 }).allow).toBe(false);
  });
  it("P0/P1 unlimited here", () => {
    expect(evaluateCaps({ ...base, priority: "P0", sameTierLast7d: 99 }).allow).toBe(true);
    expect(evaluateCaps({ ...base, priority: "P1", sameTierLast7d: 99 }).allow).toBe(true);
  });
  it("fatigue throttle: 5 ignored -> 1 promo per week", () => {
    expect(evaluateCaps({ priority: "P3", sameTierLast7d: 0, promosLast7d: 1, consecutiveIgnored: 5 })).toEqual({ allow: false, reason: "FATIGUE_THROTTLE" });
    expect(evaluateCaps({ priority: "P3", sameTierLast7d: 0, promosLast7d: 0, consecutiveIgnored: 5 }).allow).toBe(true);
    expect(evaluateCaps({ priority: "P3", sameTierLast7d: 0, promosLast7d: 1, consecutiveIgnored: 4 }).allow).toBe(true);
  });
});

describe("Golden Hour copy uses the configured multiplier", () => {
  it("shows exactly the multiplier given, never 1.5x by default", () => {
    const s = goldenHourStartCopy({ bank: "Axis Bank", amount: 4000, multiplier: 1.1 });
    const e = goldenHourEndCopy({ bank: "Axis Bank", amount: 4000, multiplier: 1.1 });
    expect(s).toContain("up to 1.1x CI Points");
    expect(e).toContain("the 1.1x multiplier resets");
    expect(s + e).not.toContain("1.5");
    expect(goldenHourStartCopy({ bank: "A", amount: 1, multiplier: 1.25 })).toContain("1.25x");
  });
  it("goldenHourMultiplier() reads GOLDEN_HOUR_MULTIPLIER", async () => {
    const { vi } = await import("vitest");
    vi.doMock("../../config/prisma", () => ({ prisma: {} }));
    vi.doMock("../../services/billpaySession.service", () => ({ fetchCardBillService: vi.fn() }));
    const { goldenHourMultiplier } = await import("../../services/cardBillCache.service");
    const prev = process.env.GOLDEN_HOUR_MULTIPLIER;
    delete process.env.GOLDEN_HOUR_MULTIPLIER;
    expect(goldenHourMultiplier()).toBe(1.1);
    process.env.GOLDEN_HOUR_MULTIPLIER = "1.2";
    expect(goldenHourMultiplier()).toBe(1.2);
    if (prev === undefined) delete process.env.GOLDEN_HOUR_MULTIPLIER; else process.env.GOLDEN_HOUR_MULTIPLIER = prev;
  });
});

describe("links + event copy", () => {
  it("url shapes", () => {
    expect(links.bill("HDFC:1234")).toBe("cikka://pay/bill/HDFC:1234");
    expect(links.billGolden("HDFC:1234")).toBe("cikka://pay/bill/HDFC:1234?boost=golden_hour");
    expect(links.order("o1")).toBe("cikka://orders/o1");
    expect(links.voucher("v1")).toBe("cikka://wallet/vouchers/v1");
  });
  it("bill paid omits unknown reward figures honestly", () => {
    expect(copy.billPaid({ amount: 500, biller: "HDFC" })).toBe("✅ Paid ₹500 to HDFC! Tap to view your payment.");
    expect(copy.billPaid({ amount: 500, biller: "HDFC", cashback: 5, points: 30 })).toContain("₹5 cashback + 30 CI Points have been added");
  });
  it("rupee formatting", () => {
    expect(fmtRupees(1234.5)).toBe("1,234.50");
  });
});
