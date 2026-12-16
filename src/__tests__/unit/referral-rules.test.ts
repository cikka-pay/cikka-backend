import { describe, expect, it, vi } from "vitest";

vi.mock("../../config/prisma", () => ({ prisma: {} }));

import {
  REFERRAL_MIN_PAY_PAISE,
  REFERRAL_MIN_PAY_RUPEES,
  checkoutRefOf,
  decideMallHold,
  last10,
  returnDaysForPolicy,
  sharedPhoneReason,
  tierPoints,
  type MallOrderLite,
} from "../../services/referralRules";
import { getReturnWindowDays } from "../../services/orderRewardLock.service";

const DAY = 86_400_000;
const T0 = new Date("2026-12-01T10:00:00Z");
const daysAfter = (d: number) => new Date(T0.getTime() + d * DAY);
const delivered = (deliveredAt: Date, returnDays = 7, extra: Partial<MallOrderLite> = {}): MallOrderLite => ({
  status: "DELIVERED",
  deliveredAt,
  returnDays,
  ...extra,
});

describe("referral tiers (T&C: 1st 300, 2nd 200, 3rd+ 50)", () => {
  it("pays 300 / 200 / 50 by unlocked-referral number", () => {
    expect(tierPoints(1)).toBe(300);
    expect(tierPoints(2)).toBe(200);
    expect(tierPoints(3)).toBe(50);
    expect(tierPoints(4)).toBe(50);
    expect(tierPoints(250)).toBe(50);
  });
  it("treats anything below 1 as the first tier", () => {
    expect(tierPoints(0)).toBe(300);
  });
});

describe("Cikka Pay minimum", () => {
  it("is ₹250", () => {
    expect(REFERRAL_MIN_PAY_RUPEES).toBe(250);
    expect(REFERRAL_MIN_PAY_PAISE).toBe(25_000);
    expect(24_999 >= REFERRAL_MIN_PAY_PAISE).toBe(false);
    expect(25_000 >= REFERRAL_MIN_PAY_PAISE).toBe(true);
  });
});

describe("return windows by product policy", () => {
  it("maps the policies", () => {
    expect(returnDaysForPolicy("7_DAY_RETURN")).toBe(7);
    expect(returnDaysForPolicy("15_DAY_RETURN")).toBe(15);
    expect(returnDaysForPolicy("30_DAY_RETURN")).toBe(30);
  });
  it("has no window for exchange-only / non-returnable items", () => {
    expect(returnDaysForPolicy("7_DAY_EXCHANGE")).toBe(0);
    expect(returnDaysForPolicy("NON_RETURNABLE")).toBe(0);
  });
  it("delegates to the one app parser (same answer as parseReturnPolicy / getReturnWindowDays)", () => {
    for (const pol of ["7_DAY_RETURN", "15 Day Return", "NON_RETURNABLE", "7_DAY_EXCHANGE", "Exchange only", "No Return", "", null, undefined, "weird"]) {
      expect(returnDaysForPolicy(pol)).toBe(getReturnWindowDays({ items: [{ product: { returnPolicy: pol } }] }));
    }
  });
  it("falls back to the 7-day default for missing / unknown policies", () => {
    expect(returnDaysForPolicy(undefined)).toBe(7);
    expect(returnDaysForPolicy(null)).toBe(7);
    expect(returnDaysForPolicy("SOMETHING_NEW")).toBe(7);
  });
});

describe("Mall hold decision", () => {
  it("waits while the order is in transit", () => {
    expect(decideMallHold([{ status: "SHIPPED", deliveredAt: null, returnDays: 7 }], daysAfter(3))).toEqual({
      action: "WAIT",
      unlockAfter: null,
    });
  });
  it("waits through the return window, then releases", () => {
    const o = [delivered(daysAfter(5), 7)];
    const mid = decideMallHold(o, daysAfter(10));
    expect(mid.action).toBe("WAIT");
    const end = decideMallHold(o, daysAfter(12));
    expect(end.action).toBe("RELEASE");
    expect(decideMallHold(o, daysAfter(11.99)).action).toBe("WAIT");
  });
  it("releases on delivery for non-returnable items", () => {
    expect(decideMallHold([delivered(daysAfter(5), 0)], daysAfter(5)).action).toBe("RELEASE");
  });
  it("uses the longest return window in the checkout", () => {
    const o = [delivered(daysAfter(5), 7), delivered(daysAfter(6), 30)];
    expect(decideMallHold(o, daysAfter(20)).action).toBe("WAIT");
    expect(decideMallHold(o, daysAfter(36)).action).toBe("RELEASE");
  });
  it("waits for every order of the checkout to be delivered", () => {
    const o = [delivered(daysAfter(5), 7), { status: "SHIPPED", deliveredAt: null, returnDays: 7 }];
    expect(decideMallHold(o, daysAfter(60)).action).toBe("WAIT");
  });
  it("voids when every order is cancelled / refused / returned", () => {
    expect(decideMallHold([{ status: "CANCELLED", deliveredAt: null, returnDays: 7 }]).action).toBe("VOID");
    expect(decideMallHold([{ status: "RETURNED", deliveredAt: null, returnDays: 7 }]).action).toBe("VOID");
    expect(decideMallHold([delivered(daysAfter(5), 7, { returned: true })], daysAfter(6)).action).toBe("VOID");
  });
  it("does not void while another order of the checkout still stands", () => {
    const o = [{ status: "CANCELLED", deliveredAt: null, returnDays: 7 }, delivered(daysAfter(5), 7)];
    expect(decideMallHold(o, daysAfter(6)).action).toBe("WAIT");
    expect(decideMallHold(o, daysAfter(13)).action).toBe("RELEASE");
  });
  it("waits while a return request is open, and a partial return alone does not void", () => {
    expect(decideMallHold([delivered(daysAfter(5), 7, { returnPending: true })], daysAfter(30)).action).toBe("WAIT");
    expect(decideMallHold([delivered(daysAfter(5), 7, { returned: false })], daysAfter(30)).action).toBe("RELEASE");
  });
  it("waits when no orders are found yet", () => {
    expect(decideMallHold([]).action).toBe("WAIT");
  });
});

describe("checkout reference", () => {
  it("strips the per-seller suffix", () => {
    expect(checkoutRefOf("order_AbC123-1")).toBe("order_AbC123");
    expect(checkoutRefOf("order_AbC123-12")).toBe("order_AbC123");
    expect(checkoutRefOf("order_AbC123")).toBe("order_AbC123");
  });
});

describe("duplicate / self-referral on phone numbers", () => {
  it("normalises to the last 10 digits", () => {
    expect(last10("+91 98765 43210")).toBe("9876543210");
    expect(last10(null)).toBe("");
  });
  it("flags a shared main or alternate number", () => {
    expect(sharedPhoneReason({ phone: "+919876543210" }, { phone: "9123456789", alternatePhone: "9876543210" })).not.toBeNull();
    expect(sharedPhoneReason({ phone: "9876543210", alternatePhone: "9000000001" }, { phone: "9000000001" })).not.toBeNull();
  });
  it("passes unrelated numbers", () => {
    expect(sharedPhoneReason({ phone: "9876543210" }, { phone: "9123456789", alternatePhone: "9000000002" })).toBeNull();
  });
  it("ignores missing numbers", () => {
    expect(sharedPhoneReason({ phone: "9876543210", alternatePhone: null }, { phone: "9123456789", alternatePhone: null })).toBeNull();
  });
});
