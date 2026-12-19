/**
 * notificationRules.ts — PURE helpers for the notification engine (no DB, no network):
 * IST maths, quiet hours, frequency caps, due-date schedule, deep links and copy.
 */
export type Priority = "P0" | "P1" | "P2" | "P3";
export type Channel = "push" | "inapp";

const IST_MS = 330 * 60 * 1000;
const HOUR = 3600_000;
const DAY = 24 * HOUR;

// ── IST maths ────────────────────────────────────────────────────────────────────────
/** UTC instant for the given IST wall-clock time (month 0-based; day may overflow). */
export function istInstant(y: number, m: number, d: number, hh = 0, mm = 0): Date {
  return new Date(Date.UTC(y, m, d, hh, mm) - IST_MS);
}
export function istParts(at: Date) {
  const x = new Date(at.getTime() + IST_MS);
  return { y: x.getUTCFullYear(), m: x.getUTCMonth(), d: x.getUTCDate(), hh: x.getUTCHours(), mm: x.getUTCMinutes() };
}
/** Minutes since IST midnight. */
export function istMinutes(at: Date): number {
  const p = istParts(at);
  return p.hh * 60 + p.mm;
}
export function istDayKey(at: Date): string {
  const p = istParts(at);
  return `${p.y}-${String(p.m + 1).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
}

// ── Quiet hours: 22:00–08:30 IST ─────────────────────────────────────────────────────
export const QUIET_START_MIN = 22 * 60;
export const QUIET_END_MIN = 8 * 60 + 30;
export const QUIET_RELEASE_MIN = 8 * 60 + 35;
export const GOLDEN_START_MIN = 9 * 60;

export function isQuietHour(at: Date): boolean {
  const m = istMinutes(at);
  return m >= QUIET_START_MIN || m < QUIET_END_MIN;
}
/** Next occurrence of `minuteOfDay` IST strictly after `at` when `at` is in the quiet window; else `at`. */
function nextIstMinute(at: Date, minuteOfDay: number): Date {
  const p = istParts(at);
  const today = istInstant(p.y, p.m, p.d, Math.floor(minuteOfDay / 60), minuteOfDay % 60);
  return today.getTime() > at.getTime() ? today : istInstant(p.y, p.m, p.d + 1, Math.floor(minuteOfDay / 60), minuteOfDay % 60);
}
/** P2/P3 held during quiet hours and released at 08:35 IST. P0/P1 are never moved. */
export function applyQuietHours(priority: Priority, at: Date): Date {
  if ((priority === "P2" || priority === "P3") && isQuietHour(at)) return nextIstMinute(at, QUIET_RELEASE_MIN);
  return at;
}
/** Golden Hour start: if the moment is overnight (quiet window) it moves to 09:00 IST. */
export function goldenHourStartAt(at: Date): Date {
  return isQuietHour(at) ? nextIstMinute(at, GOLDEN_START_MIN) : at;
}

// ── Frequency caps ───────────────────────────────────────────────────────────────────
export const WEEKLY_CAPS: Record<"P2" | "P3", number> = { P2: 3, P3: 2 };
export const THROTTLED_PROMO_WEEKLY_CAP = 1;
export const FATIGUE_THRESHOLD = 5;
export const PROMO_IGNORED_AFTER_MS = 24 * HOUR;
export const WEEK_MS = 7 * DAY;

export interface CapInput {
  priority: Priority;
  /** Delivered notifications of the same priority in the last 7 days. */
  sameTierLast7d: number;
  /** Delivered P2+P3 in the last 7 days. */
  promosLast7d: number;
  consecutiveIgnored: number;
}
export function evaluateCaps(i: CapInput): { allow: boolean; reason?: string } {
  if (i.priority === "P0" || i.priority === "P1") return { allow: true }; // P1 is capped via dedupeKey per stage
  if (i.consecutiveIgnored >= FATIGUE_THRESHOLD && i.promosLast7d >= THROTTLED_PROMO_WEEKLY_CAP) {
    return { allow: false, reason: "FATIGUE_THROTTLE" };
  }
  if (i.sameTierLast7d >= WEEKLY_CAPS[i.priority]) return { allow: false, reason: `CAP_${i.priority}_WEEKLY` };
  return { allow: true };
}

// ── Due-date schedule ────────────────────────────────────────────────────────────────
export type DueStage = "T10" | "T7" | "T3" | "T1" | "T0_AM" | "T0_PM";
const STAGES: Array<{ stage: DueStage; daysBefore: number; hh: number; mm: number }> = [
  { stage: "T10", daysBefore: 10, hh: 9, mm: 30 },
  { stage: "T7", daysBefore: 7, hh: 9, mm: 30 },
  { stage: "T3", daysBefore: 3, hh: 9, mm: 30 },
  { stage: "T1", daysBefore: 1, hh: 9, mm: 30 },
  { stage: "T0_AM", daysBefore: 0, hh: 9, mm: 30 },
  { stage: "T0_PM", daysBefore: 0, hh: 18, mm: 0 },
];

/**
 * Stages still worth sending for a bill due on `dueDate` (calendar day taken in IST).
 * A stage whose time already passed is dropped, except that a stage whose time passed earlier
 * the same IST day is sent right away (max(sendAt, now)), so a fetch at 11:00 on T-10 still
 * gets the T-10 note.
 */
export function computeDueSchedule(dueDate: Date, now: Date): Array<{ stage: DueStage; sendAt: Date }> {
  const p = istParts(dueDate);
  const todayKey = istDayKey(now);
  const out: Array<{ stage: DueStage; sendAt: Date }> = [];
  for (const s of STAGES) {
    const at = istInstant(p.y, p.m, p.d - s.daysBefore, s.hh, s.mm);
    if (at.getTime() >= now.getTime()) out.push({ stage: s.stage, sendAt: at });
    else if (istDayKey(at) === todayKey && s.stage !== "T0_PM" && s.stage !== "T0_AM") {
      out.push({ stage: s.stage, sendAt: new Date(now.getTime() + 60_000) });
    }
  }
  return out;
}

export const STAGE_TYPE: Record<DueStage, string> = {
  T10: "BILL_DUE_T10", T7: "BILL_DUE_T7", T3: "BILL_DUE_T3", T1: "BILL_DUE_T1", T0_AM: "BILL_DUE_T0", T0_PM: "BILL_DUE_T0",
};

// ── Deep links (cikka://) ────────────────────────────────────────────────────────────
export const links = {
  bill: (billId: string) => `cikka://pay/bill/${billId}`,
  billGolden: (billId: string) => `cikka://pay/bill/${billId}?boost=golden_hour`,
  walletRewards: () => "cikka://wallet/rewards",
  walletMain: () => "cikka://wallet/main",
  order: (orderId: string) => `cikka://orders/${orderId}`,
  mallUnder5000: () => "cikka://mall/collection/under-5000",
  voucher: (id: string) => `cikka://wallet/vouchers/${id}`,
  product: (id: string) => `cikka://mall/product/${id}`,
  event: (id: string) => `cikka://mall/events/${id}`,
  pay: () => "cikka://pay",
};

// ── Copy ─────────────────────────────────────────────────────────────────────────────
export function fmtRupees(n: number): string {
  return Number(n).toLocaleString("en-IN", { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 });
}
/** "24 Dec" in IST. */
export function fmtDay(d: Date): string {
  const p = istParts(d);
  return `${p.d} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][p.m]}`;
}
/** 1.1 -> "1.1" (caller appends "x"). */
export function fmtMultiplier(m: number): string {
  return String(Number(m.toFixed(2)));
}

export function dueReminderCopy(stage: DueStage, x: { bank: string; amount: number; dueDate: Date }): string {
  const a = fmtRupees(x.amount);
  switch (stage) {
    case "T10": return `Your ${x.bank} bill of ₹${a} is generated. Due in 10 days (${fmtDay(x.dueDate)})—plan your payment early on Cikka Pay.`;
    case "T7": return `7 days left for your ${x.bank} bill (₹${a}). Pay early on Cikka Pay to lock in your cashback & CI Points.`;
    case "T3": return `Only 3 days left for ${x.bank} (₹${a})! Clear your bill today to keep your Bill-Pay Streak alive.`;
    case "T1": return `🚨 Tomorrow is the last date for ${x.bank} (₹${a})! Pay via UPI in 10 seconds to avoid late fees & credit score impact.`;
    default: return `⏰ DUE TODAY: Your ${x.bank} bill of ₹${a} expires tonight! Pay now on Cikka Pay before penalty charges hit.`;
  }
}
export const DUE_TITLES: Record<DueStage, string> = {
  T10: "Bill generated", T7: "7 days left", T3: "3 days left", T1: "Last date is tomorrow", T0_AM: "Due today", T0_PM: "Due today",
};

export function goldenHourStartCopy(x: { bank: string; amount: number; multiplier: number }): string {
  return `⚡ Golden Hour is LIVE for ${x.bank}! You have 18 hours to pay your ₹${fmtRupees(x.amount)} bill and earn up to ${fmtMultiplier(x.multiplier)}x CI Points + extra cashback.`;
}
export function goldenHourEndCopy(x: { bank: string; amount: number; multiplier: number }): string {
  return `⏳ Only 2 hours left! Your 18-hour Golden Hour Boost for ${x.bank} expires soon—pay ₹${fmtRupees(x.amount)} now before the ${fmtMultiplier(x.multiplier)}x multiplier resets.`;
}
export const GOLDEN_END_AFTER_MS = 16 * HOUR;

export const copy = {
  zeroFetchNudge: (x: string) => `Instant 1-tap recharge! Top up your ${x} FASTag / Mobile on Cikka Pay—zero waiting, instant cashback + CI Points.`,
  streak: (x: string) => `🔥 Don't break your streak! Pay your ${x} bill on Cikka Pay this month to unlock your Streak Multiplier rewards.`,
  billPaid: (a: { amount: number; biller: string; cashback?: number; points?: number }) => {
    const parts: string[] = [];
    if ((a.cashback ?? 0) > 0) parts.push(`₹${fmtRupees(a.cashback!)} cashback`);
    if ((a.points ?? 0) > 0) parts.push(`${fmtRupees(a.points!)} CI Points`);
    const head = `✅ Paid ₹${fmtRupees(a.amount)} to ${a.biller}!`;
    return parts.length
      ? `${head} ${parts.join(" + ")} ${parts.length > 1 ? "have" : "has"} been added to your Rewards Wallet. Tap to view or withdraw anytime.`
      : `${head} Tap to view your payment.`;
  },
  mallOrder: (a: { orderNo: string; cashback?: number; points?: number }) => {
    const parts: string[] = [];
    if ((a.cashback ?? 0) > 0) parts.push(`₹${fmtRupees(a.cashback!)} cashback`);
    if ((a.points ?? 0) > 0) parts.push(`${fmtRupees(a.points!)} CI Points`);
    return parts.length
      ? `🛍️ Order #${a.orderNo} placed! You earned ${parts.join(" + ")}—saved directly in your Rewards Wallet.`
      : `🛍️ Order #${a.orderNo} placed! Track it inside Orders.`;
  },
  ccartOrder: (orderNo: string, points: number) => `🛍️ Order #${orderNo} confirmed using ${fmtRupees(points)} CI Points! Track your delivery inside Orders.`,
  bridge: () => "Your Rewards Wallet just got boosted! Use your CI Points & cashback on Cikka Mall.",
  profileBonus: () => "🎉 Welcome Bonus Unlocked! ₹50 Cashback + 300 CI Points are now in your Main Account, plus an Up to 2X boost on your next transaction.",
  referralHeld: (friend: string, pts: number) => `🎁 ${friend} completed a qualifying payment! ${fmtRupees(pts)} CI Points added to your Rewards Wallet (on hold until settled).`,
  referralUnlocked: (pts: number) => `🔓 ${fmtRupees(pts)} CI Points from your referral are now unlocked and ready to redeem!`,
  referralReversed: (pts: number) => `↩️ Your ${fmtRupees(pts)} referral CI Points were reversed as your friend's order was cancelled or returned.`,
  voucherRedeemed: (value: number, brand: string) => `🎟️ Voucher Unlocked! Your ₹${fmtRupees(value)} ${brand} voucher is live in your Rewards Wallet.`,
  voucherExpiring: (value: number, brand: string) => `⏳ Expiring in 48 hrs: Redeem your ₹${fmtRupees(value)} ${brand} voucher before it expires.`,
  drop: (brand: string, product: string) => `🔥 Just Dropped on Cikka Mall: ${brand} ${product} is live! Use your Main Account cashback for an instant discount.`,
  event: (name: string) => `⚡ ${name} is LIVE on Cikka Mall! Earn extra CI Points & cashback on every order today.`,
  shipped: (o: string, p: string) => `📦 Shipped! Your Cikka Mall order #${o} (${p}) is on the way.`,
  ofd: (o: string) => `🚚 Arriving today! Keep your delivery OTP ready for Order #${o}.`,
  delivered: (o: string) => `✅ Order #${o} delivered. Enjoy!`,
  rate: (p: string) => `Delivered! Share your rating for ${p} on Cikka Mall.`,
  cancelled: (o: string) => `↩️ Order #${o} cancelled. Your refund has been initiated.`,
  returnApproved: (o: string) => `✅ Return approved for Order #${o}! Shipway pickup is scheduled.`,
  returnDeclined: (o: string, reason: string) => `❌ Return request for Order #${o} was declined: ${reason}.`,
};
