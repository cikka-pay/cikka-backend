import { describe, it, expect, vi } from "vitest";

vi.mock("../../config/prisma", () => ({ prisma: {} }));
vi.mock("../../services/billpaySession.service", () => ({ fetchCardBillService: vi.fn() }));
vi.mock("../../services/razorpay.service", () => ({ razorpayService: {} }));

import {
  scorePrimaryCards, pickPrimary, banksCompatible, canonicalBank, evaluateEligibility, PRIMARY_CARD_SCORE_CONFIG,
} from "../../services/cardBillCache.service";
import { derivePayCard } from "../../services/orderPayCard.service";

const D = 24 * 3600_000;
const now = new Date("2026-12-20T10:00:00Z");
const cards = [
  { cardKey: "HDFC00000NATW1:1111", billerId: "HDFC00000NATW1", last4: "1111", lastFetchedAt: null },
  { cardKey: "AXIS00000NATKF:2222", billerId: "AXIS00000NATKF", last4: "2222", lastFetchedAt: null },
];
const order = (o: any = {}) => ({ payCardLast4: "1111", payCardBank: "HDFC", status: "DELIVERED", createdAt: new Date(now.getTime() - 5 * D), ...o });
const base = { now, billPayments: [] as any[], fetchByKey: new Map<string, number>() };

describe("primary card scoring", () => {
  it("Mall orders push a card ahead of a card with more fetches", () => {
    const fetchByKey = new Map([["AXIS00000NATKF:2222", 2]]);
    const scores = scorePrimaryCards(cards, { ...base, fetchByKey, orders: [order(), order(), order()] });
    expect(scores.get("HDFC00000NATW1:1111")).toBe(3);
    expect(pickPrimary(cards, scores)).toBe("HDFC00000NATW1:1111");
  });
  it("cancelled / returned / old orders are excluded", () => {
    const scores = scorePrimaryCards(cards, {
      ...base,
      orders: [order({ status: "CANCELLED" }), order({ status: "RETURNED" }), order({ createdAt: new Date(now.getTime() - 100 * D) })],
    });
    expect(scores.get("HDFC00000NATW1:1111")).toBe(0);
    expect(pickPrimary(cards, scores)).toBeNull(); // score > 0 required with 2+ cards
  });
  it("UPI orders (null card) are ignored", () => {
    const scores = scorePrimaryCards(cards, { ...base, orders: [order({ payCardLast4: null, payCardBank: null })] });
    expect([...scores.values()]).toEqual([0, 0]);
  });
  it("same last4 at another bank does not cross-credit", () => {
    const scores = scorePrimaryCards(cards, { ...base, orders: [order({ payCardLast4: "2222", payCardBank: "HDFC" })] });
    expect(scores.get("AXIS00000NATKF:2222")).toBe(0);
    const ok = scorePrimaryCards(cards, { ...base, orders: [order({ payCardLast4: "2222", payCardBank: "UTIB" })] });
    expect(ok.get("AXIS00000NATKF:2222")).toBe(1);
    const unknown = scorePrimaryCards(cards, { ...base, orders: [order({ payCardLast4: "2222", payCardBank: null })] });
    expect(unknown.get("AXIS00000NATKF:2222")).toBe(1);
  });
  it("payments + fetches + orders add up with equal weights; single card is primary", () => {
    const scores = scorePrimaryCards(cards, {
      ...base, orders: [order()], billPayments: [{ billerId: "HDFC00000NATW1" }], fetchByKey: new Map([["HDFC00000NATW1:1111", 1]]),
    });
    expect(scores.get("HDFC00000NATW1:1111")).toBe(3);
    expect(PRIMARY_CARD_SCORE_CONFIG.weights).toEqual({ mallOrder: 1, billPayment: 1, setuFetch: 1 });
    expect(pickPrimary([cards[0]], new Map())).toBe(cards[0].cardKey);
  });
  it("bank matching helpers", () => {
    expect(canonicalBank("UTIB")).toBe("axis");
    expect(canonicalBank("SBIN")).toBe("sbi");
    expect(banksCompatible("HDFC", "AXIS00000NATKF")).toBe(false);
    expect(banksCompatible(null, "AXIS00000NATKF")).toBe(true);
  });
});

describe("derivePayCard", () => {
  it("card payment -> last4/network/issuer; UPI -> null", () => {
    expect(derivePayCard({ method: "card", card: { last4: "4242", network: "Visa", issuer: "HDFC" } })).toEqual({
      payCardLast4: "4242", payCardNetwork: "VISA", payCardBank: "HDFC", payCardSource: "RAZORPAY",
    });
    expect(derivePayCard({ method: "upi" })).toBeNull();
    expect(derivePayCard(null)).toBeNull();
  });
  it("saved token fallback when Razorpay omits card", () => {
    expect(derivePayCard({ method: "card", token_id: "token_x" }, { last4: "1234", bankName: "ICICI Bank", cardNetwork: "Visa" })).toMatchObject({
      payCardLast4: "1234", payCardBank: "ICICI Bank", payCardSource: "SAVED_CARD",
    });
  });
});

describe("ADD_CARD vs re-add", () => {
  it("an existing cache row (remove + re-add) is subject to lock / ladder just like MANUAL", () => {
    const row: any = { billAmount: 1, minDue: 0, dueDate: null, billDate: null, billNumber: null, customerName: null,
      lastFetchedAt: new Date(now.getTime() - 3600_000), fetchCount: 1, nextFetchAt: new Date(now.getTime() + 23 * 3600_000), lastPaidAt: null };
    expect(evaluateEligibility(row, now, "ADD_CARD").canFetch).toBe(false);
    expect(evaluateEligibility(row, now, "ADD_CARD").reason).toBe(evaluateEligibility(row, now, "MANUAL").reason);
    expect(evaluateEligibility(null, now, "ADD_CARD")).toMatchObject({ canFetch: true, step: 1 });
  });
});
