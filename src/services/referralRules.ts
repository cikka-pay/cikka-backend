/**
 * Referral rules (Cikka Referral Program T&C) — pure functions, no database, so they're easy to test.
 *
 *  - The referrer is rewarded on the friend's first qualifying real-money payment:
 *      Cikka Pay: a successful bill payment of ₹250 or more · Cikka Mall: any real-money order.
 *  - Reward per unlocked referral: 1st = 300 CI Points, 2nd = 200, 3rd and later = 50.
 *  - Mall rewards stay on hold through delivery + the product's return window.
 *  - No PAN / KYC step anywhere in the referral rules.
 */
import { RETURN_WINDOW_DAYS, returnPolicyToDays } from "./orderRewardLock.service";

/** Minimum successful bill payment (₹) that qualifies. */
export const REFERRAL_MIN_PAY_RUPEES = 250;
export const REFERRAL_MIN_PAY_PAISE = REFERRAL_MIN_PAY_RUPEES * 100;

/** CI Points the referrer gets for their Nth UNLOCKED referral (tier is decided at unlock). */
export function tierPoints(tier: number): number {
  if (tier <= 1) return 300;
  if (tier === 2) return 200;
  return 50;
}

const DAY_MS = 86_400_000;

/**
 * Return window (days) from a product's returnPolicy. DELEGATES to the one app-wide parser
 * (orderRewardLock.service parseReturnPolicy): exchange-only / non-returnable = 0 (reward unlocks on
 * delivery); unknown / missing policy = RETURN_WINDOW_DAYS (7).
 */
export function returnDaysForPolicy(policy?: string | null): number {
  return returnPolicyToDays(policy) ?? RETURN_WINDOW_DAYS;
}

export interface MallOrderLite {
  status: string;
  deliveredAt: Date | null;
  /** Longest return window among the order's items. */
  returnDays: number;
  /** Every unit of this order was returned (a partial return leaves it standing). */
  returned?: boolean;
  /** A return request is open (REQUESTED / APPROVED, not yet refunded): wait for its outcome. */
  returnPending?: boolean;
}

export type MallHoldDecision =
  | { action: "VOID"; reason: string }
  | { action: "WAIT"; unlockAfter: Date | null }
  | { action: "RELEASE"; unlockAfter: Date };

/**
 * What to do with a held Mall referral reward, given every order of that checkout.
 *  - VOID: every order was cancelled / refused (RTO) / returned → the friend's purchase didn't stand.
 *  - WAIT: still in transit, or the return window is still open.
 *  - RELEASE: all remaining orders are delivered and past their return window.
 * One cancelled/returned item doesn't void the reward while another order of the checkout stands.
 */
export function decideMallHold(orders: MallOrderLite[], now: Date = new Date()): MallHoldDecision {
  if (orders.length === 0) return { action: "WAIT", unlockAfter: null };
  const active = orders.filter((o) => o.status !== "CANCELLED" && o.status !== "RETURNED" && !o.returned);
  if (active.length === 0) return { action: "VOID", reason: "All orders were cancelled, refused or returned" };
  if (active.some((o) => o.status !== "DELIVERED" || !o.deliveredAt || o.returnPending)) {
    return { action: "WAIT", unlockAfter: null };
  }
  const end = new Date(
    Math.max(...active.map((o) => (o.deliveredAt as Date).getTime() + o.returnDays * DAY_MS))
  );
  return now.getTime() >= end.getTime() ? { action: "RELEASE", unlockAfter: end } : { action: "WAIT", unlockAfter: end };
}

/** Razorpay checkout id a Mall order belongs to ("order_X" or "order_X-2" → "order_X"). */
export function checkoutRefOf(orderNumber: string): string {
  return String(orderNumber || "").replace(/-\d+$/, "");
}

/** Last 10 digits of a phone number (country code / spaces stripped). */
export function last10(phone?: string | null): string {
  return String(phone ?? "").replace(/\D/g, "").slice(-10);
}

/**
 * Self-referral / duplicate-account check on phone numbers: the friend's number or alternate number
 * may not be the referrer's number or alternate number. Returns a reason, or null if clean.
 */
export function sharedPhoneReason(
  referrer: { phone?: string | null; alternatePhone?: string | null },
  friend: { phone?: string | null; alternatePhone?: string | null }
): string | null {
  const referrerNumbers = new Set([last10(referrer.phone), last10(referrer.alternatePhone)].filter((n) => n.length === 10));
  const friendNumbers = [last10(friend.phone), last10(friend.alternatePhone)].filter((n) => n.length === 10);
  return friendNumbers.some((n) => referrerNumbers.has(n)) ? "Friend and referrer share a mobile number" : null;
}
