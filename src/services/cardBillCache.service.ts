/**
 * cardBillCache.service.ts — per-card Setu bill cache, once-per-cycle auto-fetch, minus-on-payment logic, streak / Primary Card.
 *
 * BBPS / NPCI return exactly one full bill cycle, never a mid-cycle bill. So there is NO manual fetch:
 *  - ADD_CARD fetches the current bill once (a re-add is served from the cache).
 *  - AUTO (daily cron, only with the user's consent) fetches again when the next bill is expected
 *    (about one month after the last bill date) and retries daily, at most AUTO_MAX_MISSES times.
 * The last bill stays visible until a new one arrives. BACKGROUND/app-open fetches are always refused.
 * Pure helpers are exported for unit tests; the DB-facing functions are thin wrappers around them.
 */
import { prisma } from "../config/prisma";
import { Prisma } from "../generated/prisma/client";
import { fetchCardBillService, type FetchCardBillResult } from "./billpaySession.service";
import type { FetchCardBillBody } from "../validations/billpay.validation";

export type FetchReason = "ADD_CARD" | "AUTO" | "BACKGROUND";
export type EligibilityReason = "OK" | "CYCLE_LOCKED" | "NOT_DUE_YET" | "NO_CONSENT" | "RETRY_LIMIT" | "DEAD_CARD" | null;

export interface Eligibility {
  canFetch: boolean;
  reason: EligibilityReason;
  /** When the next bill is expected (the next automatic fetch), or null. */
  nextFetchAt: string | null;
  lockedUntil: string | null;
  /** Consecutive automatic fetches that found no new bill. */
  fetchCount: number;
  step: number;
}

export interface CardBill {
  billAmount: number;
  minDue: number;
  dueDate: string | null;
  billDate: string | null;
  billNumber: string | null;
  customerName: string | null;
  lastFetchedAt: string;
  lastPaidAt: string | null;
}

// ── Constants ─────────────────────────────────────────────────────────────────────────
const HOUR = 3600_000;
const DAY = 24 * HOUR;
/** Daily retries after the expected bill date when the issuer has not published the new bill yet. */
export const AUTO_MAX_MISSES = 5;
export const DEAD_CARD_DAYS = 62;

/**
 * Categories that never need a bill fetch and just count as +1 payment for the 5:1 ratio.
 * Matched as case-insensitive substrings of Setu's `billerCategory` (names are best guesses; they flow
 * through the webhook like every other category, which is category-agnostic and records BbpsTransaction rows).
 */
export const ZERO_FETCH_CATEGORY_KEYWORDS = ["prepaid", "recharge", "fastag", "ncmc", "ott", "subscription"] as const;
export function isZeroFetchCategory(category?: string | null): boolean {
  const c = (category || "").toLowerCase();
  return !!c && ZERO_FETCH_CATEGORY_KEYWORDS.some((k) => c.includes(k));
}
export function isCreditCardCategory(category?: string | null): boolean {
  return (category || "").toLowerCase().includes("credit");
}

/**
 * Product assumptions (NOT from the spec): streak 2 -> 1.05x, 3 -> 1.10x, 4+ -> 1.15x; Golden Hour 1.1x
 * (spec allows "up to 1.5x"); combined cap 1.25x. Applied only to FULL / TIER1 payments.
 */
export const REWARD_BOOST_CONFIG = {
  streakMultipliers: { 2: 1.05, 3: 1.1, 4: 1.15 } as Record<number, number>,
  combinedCap: 1.25,
  goldenHourDaysLeftMax: 6,
};
export function goldenHourMultiplier(): number {
  const v = Number(process.env.GOLDEN_HOUR_MULTIPLIER ?? 1.1);
  return Number.isFinite(v) && v >= 1 && v <= 1.5 ? v : 1.1;
}
export const GOLDEN_HOUR_MULTIPLIER = 1.1;

// ── Pure helpers ──────────────────────────────────────────────────────────────────────
export interface CacheLike {
  billAmount: number | string | Prisma.Decimal;
  minDue: number | string | Prisma.Decimal;
  dueDate: Date | null;
  billDate: Date | null;
  billNumber: string | null;
  customerName: string | null;
  lastFetchedAt: Date | null;
  fetchCount: number;
  nextFetchAt: Date | null;
  lastPaidAt: Date | null;
  autoFetchConsent?: boolean;
  createdAt?: Date;
}

export function cardKeyOf(billerId: string, last4: string): string {
  return `${billerId}:${last4.replace(/\D/g, "").slice(-4)}`;
}

/** No successful card-bill payment in ~two bill cycles (62d since lastPaidAt, else since creation). */
export function isDeadCard(c: Pick<CacheLike, "lastPaidAt" | "createdAt">, now: Date): boolean {
  const ref = c.lastPaidAt ?? c.createdAt;
  if (!ref) return false;
  return now.getTime() - ref.getTime() > DEAD_CARD_DAYS * DAY;
}

export function dueDaysLeft(dueDate: Date | null, now: Date): number | null {
  if (!dueDate) return null;
  return Math.ceil((dueDate.getTime() - now.getTime()) / DAY);
}

function addMonthsUtc(d: Date, n: number): Date {
  const r = new Date(d.getTime());
  const day = r.getUTCDate();
  r.setUTCDate(1);
  r.setUTCMonth(r.getUTCMonth() + n);
  const last = new Date(Date.UTC(r.getUTCFullYear(), r.getUTCMonth() + 1, 0)).getUTCDate();
  r.setUTCDate(Math.min(day, last));
  return r;
}

/**
 * When the NEXT bill should be published: one calendar month after this bill's date. Without a bill date, a
 * ~20-day cycle is assumed (bill date = due date - 20 days). Never earlier than tomorrow.
 */
export function expectedNextBillAt(c: { billDate: Date | null; dueDate: Date | null }, now: Date): Date | null {
  const ref = c.billDate ?? (c.dueDate ? new Date(c.dueDate.getTime() - 20 * DAY) : null);
  if (!ref) return null;
  const next = addMonthsUtc(ref, 1);
  const floor = new Date(now.getTime() + DAY);
  return next.getTime() < floor.getTime() ? floor : next;
}

export function evaluateEligibility(c: CacheLike | null, now: Date, reason: FetchReason = "ADD_CARD"): Eligibility {
  const misses = c?.fetchCount ?? 0;
  const base = { fetchCount: misses, step: Math.min(misses + 1, AUTO_MAX_MISSES) };
  const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
  const no = (r: EligibilityReason): Eligibility => ({ canFetch: false, reason: r, nextFetchAt: iso(c?.nextFetchAt), lockedUntil: null, ...base });
  const yes = (): Eligibility => ({ canFetch: true, reason: "OK", nextFetchAt: iso(c?.nextFetchAt), lockedUntil: null, ...base });
  if (reason === "BACKGROUND") return no("CYCLE_LOCKED");
  if (!c) return reason === "ADD_CARD" ? yes() : no("NOT_DUE_YET");
  if (reason === "ADD_CARD") {
    // A bill already exists for this card: the cycle's bill is final, so a re-add never calls Setu again.
    if (c.lastFetchedAt) return no("CYCLE_LOCKED");
    return misses >= 3 ? no("RETRY_LIMIT") : yes(); // earlier first attempt failed
  }
  // AUTO
  if (!c.autoFetchConsent) return no("NO_CONSENT");
  if (isDeadCard(c, now)) return no("DEAD_CARD");
  if (misses >= AUTO_MAX_MISSES) return no("RETRY_LIMIT");
  if (!c.nextFetchAt || c.nextFetchAt > now) return no("NOT_DUE_YET");
  return yes();
}

/** Minus logic: bill / min-due reduce by the paid amount, never below 0. */
export function minusPayment(c: { billAmount: number; minDue: number }, paid: number): { billAmount: number; minDue: number } {
  const r2 = (n: number) => Math.round(n * 100) / 100;
  return { billAmount: Math.max(0, r2(c.billAmount - paid)), minDue: Math.max(0, r2(c.minDue - paid)) };
}

const IST_OFFSET_MS = 330 * 60 * 1000;
export function istMonthKey(at: Date): string {
  const d = new Date(at.getTime() + IST_OFFSET_MS);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}
function prevMonthKey(key: string): string {
  const [y, m] = key.split("-").map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
}
/** Streak count once a payment lands at `at` (idempotent within the same IST month). */
export function projectedStreak(streakCount: number, lastStreakMonth: string | null, at: Date): { streakCount: number; month: string } {
  const month = istMonthKey(at);
  if (lastStreakMonth === month) return { streakCount: Math.max(1, streakCount), month };
  if (lastStreakMonth && lastStreakMonth === prevMonthKey(month)) return { streakCount: streakCount + 1, month };
  return { streakCount: 1, month };
}

export function streakMultiplier(streak: number): number {
  if (streak < 2) return 1;
  const t = REWARD_BOOST_CONFIG.streakMultipliers;
  return t[Math.min(streak, 4)] ?? 1;
}

/** Golden Hour applies on the Primary Card when 0 <= dueDaysLeft <= 6 (overdue excluded). */
export function computeRewardMultiplier(p: { isPrimary: boolean; dueDaysLeft: number | null; streak: number }): {
  golden: number; streak: number; total: number;
} {
  const golden =
    p.isPrimary && p.dueDaysLeft !== null && p.dueDaysLeft >= 0 && p.dueDaysLeft <= REWARD_BOOST_CONFIG.goldenHourDaysLeftMax
      ? goldenHourMultiplier()
      : 1;
  const streak = streakMultiplier(p.streak);
  const total = Math.min(REWARD_BOOST_CONFIG.combinedCap, Math.round(golden * streak * 10000) / 10000);
  return { golden, streak, total };
}

export const RATIO_ALERT_THRESHOLD = 4.0;
export function computeRatio(fetches: number, payments: number): { ratio: number | null; alert: boolean } {
  if (payments <= 0) return { ratio: fetches > 0 ? null : 0, alert: fetches > 0 };
  const ratio = Math.round((fetches / payments) * 100) / 100;
  return { ratio, alert: ratio > RATIO_ALERT_THRESHOLD };
}

// ── Serialisation ─────────────────────────────────────────────────────────────────────
const num = (v: any) => Number(v ?? 0);
export function toCardBill(c: CacheLike): CardBill | null {
  if (!c.lastFetchedAt) return null;
  return {
    billAmount: num(c.billAmount),
    minDue: num(c.minDue),
    dueDate: c.dueDate ? c.dueDate.toISOString() : null,
    billDate: c.billDate ? c.billDate.toISOString() : null,
    billNumber: c.billNumber,
    customerName: c.customerName,
    lastFetchedAt: c.lastFetchedAt.toISOString(),
    lastPaidAt: c.lastPaidAt ? c.lastPaidAt.toISOString() : null,
  };
}

function parseDate(v?: string | null): Date | null {
  if (!v) return null;
  const s = String(v).trim();
  const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(s);
  const d = m ? new Date(Date.UTC(+m[3], +m[2] - 1, +m[1])) : new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}
function parseMoney(v?: string | null): number {
  const n = Number(String(v ?? "0").replace(/,/g, ""));
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : 0;
}

// ── Fetch orchestration ───────────────────────────────────────────────────────────────
export type PolicyOutcome = {
  http: 200;
  result: FetchCardBillResult & Record<string, unknown>;
  bill: CardBill | null;
  cached: boolean;
  eligibility: Eligibility;
};

function legacyFromCache(c: CacheLike): FetchCardBillResult {
  const amount = num(c.billAmount);
  return {
    status: amount > 0 ? "SUCCESS" : "NO_BILL_DUE",
    billAmount: amount.toFixed(2),
    minDue: num(c.minDue).toFixed(2),
    dueDate: c.dueDate ? c.dueDate.toISOString() : undefined,
    billDate: c.billDate ? c.billDate.toISOString() : undefined,
    billNumber: c.billNumber ?? undefined,
    customerName: c.customerName ?? undefined,
  };
}

const logFetch = (userId: string, cardKey: string, reason: string, outcome: string) =>
  prisma.billFetchLog.create({ data: { userId, cardKey, reason, outcome } }).catch((e: any) =>
    console.error(`[BBPS Fetch] log write failed: ${e?.message}`)
  );

const SETUP_FAILURES = ["LINK_CREATION_FAILED", "SETU_PAGE_UNAVAILABLE", "NO_SECRET", "INTERNAL_ERROR", "FETCH_INIT_FAILED"];

export async function fetchCardBillWithPolicy(
  userId: string,
  body: FetchCardBillBody & { cardKey?: string; cardId?: string; autoFetchConsent?: boolean },
  reason: Exclude<FetchReason, "BACKGROUND">,
  deps: { setuFetch?: typeof fetchCardBillService; now?: () => Date } = {}
): Promise<PolicyOutcome> {
  const setuFetch = deps.setuFetch ?? fetchCardBillService;
  const now = (deps.now ?? (() => new Date()))();
  const last4 = body.last4.replace(/\D/g, "").slice(-4);
  // Always derived server-side: a client-chosen key would give every attempt a fresh row.
  const cardKey = cardKeyOf(body.billerId, last4);
  const where = { userId_cardKey: { userId, cardKey } };

  const existing = await prisma.cardBillCache.findUnique({ where });
  const elig = evaluateEligibility(existing, now, reason);
  const bill = existing ? toCardBill(existing) : null;

  // Consent can be given (or withdrawn) with the add-card request.
  if (existing && typeof body.autoFetchConsent === "boolean" && existing.autoFetchConsent !== body.autoFetchConsent) {
    await prisma.cardBillCache.update({ where, data: { autoFetchConsent: body.autoFetchConsent } });
  }

  if (!elig.canFetch) {
    await logFetch(userId, cardKey, reason, existing ? "CACHE_HIT" : "REFUSED");
    if (existing) return { http: 200, result: legacyFromCache(existing) as any, bill, cached: true, eligibility: elig };
    return { http: 200, result: { status: "FAILED", code: "NOT_ALLOWED" } as any, bill: null, cached: false, eligibility: elig };
  }

  // Claim the fetch atomically (one allowed fetch = one Setu session, even under concurrent calls).
  if (!existing) {
    try {
      await prisma.cardBillCache.create({
        data: { userId, cardKey, cardId: body.cardId ?? null, billerId: body.billerId, last4, fetchCount: 0, autoFetchConsent: body.autoFetchConsent === true },
      });
    } catch (e: any) {
      if (e?.code !== "P2002") throw e;
      return fetchCardBillWithPolicy(userId, body, reason, deps); // lost the race: re-evaluate
    }
  } else {
    const claimed = await prisma.cardBillCache.updateMany({
      where: { id: existing.id, fetchCount: existing.fetchCount, nextFetchAt: existing.nextFetchAt, lastFetchedAt: existing.lastFetchedAt },
      data: reason === "AUTO"
        ? { nextFetchAt: new Date(now.getTime() + DAY) } // tomorrow is the retry if nothing new shows up
        : { fetchCount: existing.fetchCount + 1, ...(body.cardId ? { cardId: body.cardId } : {}) },
    });
    if (claimed.count === 0) return fetchCardBillWithPolicy(userId, body, reason, deps);
  }

  const result = (await setuFetch(userId, body)) as FetchCardBillResult & Record<string, unknown>;
  console.log(`[BillPay] card bill fetch reason=${reason} biller=${body.billerId} status=${result.status}${result.code ? ` code=${result.code}` : ""}`);

  // Our own setup failed before the issuer was asked: the user did nothing wrong, give the attempt back.
  if (result.status === "FAILED" && SETUP_FAILURES.includes(String(result.code))) {
    await prisma.cardBillCache.updateMany({
      where: { userId, cardKey },
      data: { fetchCount: existing?.fetchCount ?? 0, nextFetchAt: existing?.nextFetchAt ?? null },
    });
    await logFetch(userId, cardKey, reason, "FAILED");
    const after = await prisma.cardBillCache.findUnique({ where });
    return { http: 200, result, bill: after ? toCardBill(after) : null, cached: false, eligibility: evaluateEligibility(after, now, reason) };
  }

  // Setu was called: counts as a fetch for the ratio whatever the result.
  await logFetch(userId, cardKey, reason, "SETU_CALL");

  const noBill = result.status === "NO_BILL_DUE" || (result.status === "FAILED" && /NO.?BILL|NO.?DUE|BILL.?NOT.?FOUND/i.test(String(result.code ?? "")));
  let isNewBill = false;
  if (result.status === "SUCCESS" || noBill) {
    const amt = noBill ? 0 : parseMoney(result.billAmount);
    const newBillDate = noBill ? null : parseDate(result.billDate);
    const newDue = noBill ? null : parseDate(result.dueDate);
    const newNumber = noBill ? null : result.billNumber ?? null;
    const sameBill =
      !!existing?.lastFetchedAt &&
      ((newNumber && newNumber === existing.billNumber) ||
        (!newNumber && !!newDue && !!existing.dueDate && newDue.getTime() === existing.dueDate.getTime()));
    isNewBill = !sameBill && !noBill && amt > 0;
    if (reason === "AUTO" && !isNewBill) {
      // The issuer has not published the next bill yet: keep showing the last cycle, try again tomorrow.
      const misses = (existing?.fetchCount ?? 0) + 1;
      await prisma.cardBillCache.update({
        where,
        data: { fetchCount: misses, nextFetchAt: misses >= AUTO_MAX_MISSES ? null : new Date(now.getTime() + DAY) },
      });
    } else {
      await prisma.cardBillCache.update({
        where,
        data: {
          billAmount: amt,
          minDue: noBill ? 0 : parseMoney(result.minDue),
          dueDate: newDue,
          billDate: newBillDate,
          billNumber: newNumber,
          customerName: result.customerName ?? existing?.customerName ?? null,
          lastFetchedAt: now,
          fetchCount: 0,
          nextFetchAt: expectedNextBillAt({ billDate: newBillDate, dueDate: newDue }, now),
        },
      });
    }
    if (isNewBill || reason === "ADD_CARD") {
      // Fresh bill: (re)schedule due-date reminders / Golden Hour (best effort, never blocks the fetch).
      void import("./notificationTriggers.service").then(async (m) => {
        await m.scheduleBillNotifications(userId, now);
        if (reason === "AUTO" && isNewBill) await m.notifyBillFetched({ userId, cardKey });
      }).catch(() => {});
    }
  } else if (reason === "AUTO") {
    const misses = (existing?.fetchCount ?? 0) + 1;
    await prisma.cardBillCache.update({
      where,
      data: { fetchCount: misses, nextFetchAt: misses >= AUTO_MAX_MISSES ? null : new Date(now.getTime() + DAY) },
    });
  }
  const after = await prisma.cardBillCache.findUnique({ where });
  return { http: 200, result, bill: after ? toCardBill(after) : null, cached: false, eligibility: evaluateEligibility(after, now, reason) };
}

/** Daily cron: fetch the new bill for every consenting card whose next bill is expected. Sequential, capped. */
export async function runAutoBillFetch(now = new Date(), limit = 200): Promise<{ due: number; fetched: number }> {
  const rows = await prisma.cardBillCache.findMany({
    where: { autoFetchConsent: true, nextFetchAt: { lte: now }, fetchCount: { lt: AUTO_MAX_MISSES } },
    orderBy: { nextFetchAt: "asc" },
    take: limit,
  });
  let fetched = 0;
  for (const r of rows) {
    try {
      const user = await prisma.user.findUnique({ where: { id: r.userId }, select: { phone: true } });
      const out = await fetchCardBillWithPolicy(
        r.userId,
        { billerId: r.billerId, last4: r.last4, mobileNumber: user?.phone ? String(user.phone).replace(/\D/g, "").slice(-10) : undefined } as any,
        "AUTO",
        { now: () => now }
      );
      if (!out.cached) fetched++;
    } catch (e: any) {
      console.error(`[Auto Bill Fetch] ${r.cardKey} failed: ${e?.message}`);
    }
  }
  return { due: rows.length, fetched };
}

// ── Card list / primary ───────────────────────────────────────────────────────────────
/**
 * Primary Card = the card used most on Cikka Mall plus fetched / paid most on Cikka Pay (last 90 days).
 * All three signals currently weigh the same (1 point each); change them here only.
 */
export const PRIMARY_CARD_SCORE_CONFIG = {
  windowDays: 90,
  weights: { mallOrder: 1, billPayment: 1, setuFetch: 1 },
  /** Mall orders in these statuses never count. */
  excludedOrderStatuses: ["CANCELLED", "RETURNED"] as readonly string[],
};

/** Issuer / bank text (Razorpay issuer code like "UTIB", a bank name, or a Setu billerId prefix) -> canonical bank, or null if unknown. */
const BANK_ALIASES: Array<[string, RegExp]> = [
  ["hdfc", /hdfc/i], ["icici", /icic/i], ["sbi", /^sbin|^sbic|\bsbi\b|state bank/i], ["axis", /axis|^utib/i],
  ["kotak", /kotak|^kkbk|^kota/i], ["idfc", /idfc|^idfb/i], ["rbl", /\brbl|^ratn|^rblb/i], ["yes", /^yesb|yes bank/i],
  ["indusind", /indus|^indb|^indu/i], ["federal", /federal|^fdrl|^fede/i], ["canara", /canara|^cnrb|^cana/i],
  ["au", /^aubl|^auba|au small|au bank/i], ["pnb", /punjab|^punb|^punj/i], ["hsbc", /hsbc/i], ["sbm", /^sbmb|sbm bank/i],
  ["union", /union bank|^ubin|^unio/i], ["dbs", /^dbs/i], ["indian", /indian bank|^idib|^indi/i], ["iob", /overseas|^ioba|^iobc/i],
  ["csb", /^csb/i], ["bandhan", /bandhan|^band|^bdbl/i], ["idbi", /^idbi|^ibkl/i], ["boi", /bank of india|^bkid/i], ["bob", /baroda|^barb/i],
];
export function canonicalBank(raw?: string | null): string | null {
  const t = String(raw || "").trim();
  if (!t) return null;
  for (const [k, re] of BANK_ALIASES) if (re.test(t)) return k;
  return null;
}
/** Both banks known and different -> different cards (same last4 across banks must not cross-credit). */
export function banksCompatible(a?: string | null, b?: string | null): boolean {
  const ca = canonicalBank(a), cb = canonicalBank(b);
  return !ca || !cb || ca === cb;
}

export interface ScoreCard { cardKey: string; billerId: string; last4: string; lastFetchedAt: Date | null }
export interface ScoreInputs {
  now: Date;
  /** Mall / C-Cart orders with the paying card recorded. */
  orders: Array<{ payCardLast4: string | null; payCardBank: string | null; status: string; createdAt: Date }>;
  /** Successful credit-card bill payments (by biller). */
  billPayments: Array<{ billerId: string | null; createdAt?: Date }>;
  /** Counted Setu fetches per cardKey. */
  fetchByKey: Map<string, number>;
}
export function scorePrimaryCards(cards: ScoreCard[], inp: ScoreInputs): Map<string, number> {
  const c = PRIMARY_CARD_SCORE_CONFIG;
  const since = inp.now.getTime() - c.windowDays * DAY;
  const out = new Map<string, number>();
  for (const card of cards) {
    const bank = card.billerId;
    const mall = inp.orders.filter(
      (o) =>
        o.payCardLast4 === card.last4 &&
        !c.excludedOrderStatuses.includes(o.status) &&
        o.createdAt.getTime() >= since &&
        banksCompatible(o.payCardBank, bank)
    ).length;
    const pays = inp.billPayments.filter((p) => p.billerId === card.billerId).length;
    const fetches = inp.fetchByKey.get(card.cardKey) ?? 0;
    out.set(card.cardKey, mall * c.weights.mallOrder + pays * c.weights.billPayment + fetches * c.weights.setuFetch);
  }
  return out;
}

export function pickPrimary(cards: ScoreCard[], scores: Map<string, number>): string | null {
  if (cards.length === 0) return null;
  if (cards.length === 1) return cards[0].cardKey;
  let best: { key: string; score: number; at: number } | null = null;
  for (const r of cards) {
    const score = scores.get(r.cardKey) ?? 0;
    const at = r.lastFetchedAt?.getTime() ?? 0;
    if (!best || score > best.score || (score === best.score && at > best.at)) best = { key: r.cardKey, score, at };
  }
  return best && best.score > 0 ? best.key : null;
}

export async function computePrimaryCardKey(userId: string, now = new Date()): Promise<string | null> {
  const rows = await prisma.cardBillCache.findMany({ where: { userId } });
  if (rows.length === 0) return null;
  if (rows.length === 1) return rows[0].cardKey;
  const since = new Date(now.getTime() - PRIMARY_CARD_SCORE_CONFIG.windowDays * DAY);
  const [paid, fetches, orders] = await Promise.all([
    prisma.bbpsTransaction.findMany({
      where: { userId, status: "SUCCESS", createdAt: { gte: since }, category: { contains: "credit", mode: "insensitive" } },
      select: { billerId: true, createdAt: true },
    }),
    prisma.billFetchLog.groupBy({ by: ["cardKey"], where: { userId, outcome: "SETU_CALL", createdAt: { gte: since } }, _count: { _all: true } }),
    prisma.order.findMany({
      where: { userId, payCardLast4: { not: null }, createdAt: { gte: since }, status: { notIn: PRIMARY_CARD_SCORE_CONFIG.excludedOrderStatuses as any } },
      select: { payCardLast4: true, payCardBank: true, status: true, createdAt: true },
    }),
  ]);
  const fetchByKey = new Map<string, number>(fetches.map((f: any) => [f.cardKey, f._count._all as number]));
  const cards: ScoreCard[] = rows.map((r) => ({ cardKey: r.cardKey, billerId: r.billerId, last4: r.last4, lastFetchedAt: r.lastFetchedAt }));
  const scores = scorePrimaryCards(cards, { now, orders: orders as any, billPayments: paid as any, fetchByKey });
  return pickPrimary(cards, scores);
}

export async function listCardBills(userId: string, now = new Date()) {
  const rows = await prisma.cardBillCache.findMany({ where: { userId }, orderBy: { createdAt: "asc" } });
  const primary = await computePrimaryCardKey(userId, now);
  return {
    cards: rows.map((c) => ({
      cardKey: c.cardKey,
      ...(c.cardId ? { cardId: c.cardId } : {}),
      bill: toCardBill(c),
      eligibility: evaluateEligibility(c, now, "ADD_CARD"),
      autoFetchConsent: c.autoFetchConsent,
      isPrimary: c.cardKey === primary,
      streakCount: c.streakCount,
      dueDaysLeft: dueDaysLeft(c.dueDate, now),
    })),
  };
}

// ── Payment matching, minus logic, reward context ─────────────────────────────────────
/**
 * Which cache row a payment belongs to. The Setu webhook carries billerId + mobile but no last4, so: rows of
 * that biller; if several, the one whose last4 appears in the raw payload, else the one whose billAmount is
 * closest to the amount paid (ties: most recently fetched).
 */
export function pickCacheRow<T extends { last4: string; billAmount: any; lastFetchedAt: Date | null }>(
  rows: T[], amountPaid: number, rawPayload?: unknown
): T | null {
  if (rows.length === 0) return null;
  if (rows.length === 1) return rows[0];
  const text = rawPayload ? JSON.stringify(rawPayload) : "";
  if (text) {
    const hit = rows.filter((r) => new RegExp(`(?<!\\d)${r.last4}(?!\\d)`).test(text));
    if (hit.length === 1) return hit[0];
  }
  return [...rows].sort((a, b) => {
    const da = Math.abs(num(a.billAmount) - amountPaid), db = Math.abs(num(b.billAmount) - amountPaid);
    return da - db || (b.lastFetchedAt?.getTime() ?? 0) - (a.lastFetchedAt?.getTime() ?? 0);
  })[0];
}

export async function findCacheRowForPayment(userId: string, billerId: string | null | undefined, amountPaid: number, rawPayload?: unknown) {
  if (!billerId) return null;
  const rows = await prisma.cardBillCache.findMany({ where: { userId, billerId } });
  return pickCacheRow(rows, amountPaid, rawPayload);
}

/**
 * SUCCESS card-bill payment of Rs P: cache.billAmount/minDue -= P (floor 0), lastPaidAt = now
 * (the cycle schedule is kept), streak updated. Idempotent per transaction id (lastPaidTxnId). No Setu call.
 */
export async function applyCardPaymentToCache(p: {
  userId: string; txnId: string; billerId?: string | null; category?: string | null;
  amountPaid: number; rawPayload?: unknown; paidAt?: Date | null;
}): Promise<{ applied: boolean }> {
  type Applied = { applied: boolean; cardKey?: string; remaining?: number };
  if (!isCreditCardCategory(p.category) || !(p.amountPaid > 0)) return { applied: false };
  const row = await findCacheRowForPayment(p.userId, p.billerId, p.amountPaid, p.rawPayload);
  if (!row) return { applied: false };
  const at = p.paidAt ?? new Date();
  return prisma.$transaction(async (tx): Promise<Applied> => {
    const fresh = await tx.cardBillCache.findUnique({ where: { id: row.id } });
    if (!fresh || fresh.lastPaidTxnId === p.txnId) return { applied: false };
    const m = minusPayment({ billAmount: num(fresh.billAmount), minDue: num(fresh.minDue) }, p.amountPaid);
    const s = projectedStreak(fresh.streakCount, fresh.lastStreakMonth, at);
    await tx.cardBillCache.update({
      where: { id: fresh.id },
      data: {
        billAmount: m.billAmount, minDue: m.minDue, lastPaidAt: at, lastPaidTxnId: p.txnId,
        streakCount: s.streakCount, lastStreakMonth: s.month,
      },
    });
    return { applied: true, cardKey: fresh.cardKey, remaining: m.billAmount };
  }).then(async (r) => {
    if (r.applied && r.cardKey) {
      // Payment landed: instantly purge pending reminders + Golden Hour alerts; re-schedule only if some bill remains.
      try {
        const nt = await import("./notificationTriggers.service");
        const eng = await import("./notificationEngine.service");
        await eng.cancelByKey(nt.billCancelKey(r.cardKey));
        if ((r.remaining ?? 0) > 0) void nt.scheduleBillNotifications(p.userId);
      } catch (e: any) {
        console.warn(`[CardBill] notification cancel failed: ${e?.message}`);
      }
    }
    return { applied: r.applied };
  });
}

/** Multiplier context for a payment that is being (or about to be) rewarded. */
export async function resolveRewardMultiplier(p: {
  userId: string; billerId?: string | null; category?: string | null; amountPaid: number; rawPayload?: unknown; at?: Date;
}): Promise<{ golden: number; streak: number; total: number }> {
  const none = { golden: 1, streak: 1, total: 1 };
  if (!isCreditCardCategory(p.category)) return none;
  const row = await findCacheRowForPayment(p.userId, p.billerId, p.amountPaid, p.rawPayload);
  if (!row) return none;
  const at = p.at ?? new Date();
  const primary = await computePrimaryCardKey(p.userId, at);
  const s = projectedStreak(row.streakCount, row.lastStreakMonth, at);
  return computeRewardMultiplier({ isPrimary: row.cardKey === primary, dueDaysLeft: dueDaysLeft(row.dueDate, at), streak: s.streakCount });
}

// ── 5:1 monitor ───────────────────────────────────────────────────────────────────────
export async function computeBbpsRatio(now = new Date(), windowDays = 30) {
  const since = new Date(now.getTime() - windowDays * DAY);
  const [fetches, payments] = await Promise.all([
    prisma.billFetchLog.count({ where: { outcome: "SETU_CALL", createdAt: { gte: since } } }),
    prisma.bbpsTransaction.count({ where: { status: "SUCCESS", createdAt: { gte: since } } }),
  ]);
  const { ratio, alert } = computeRatio(fetches, payments);
  return { fetches, payments, ratio, alert, window: { days: windowDays, since: since.toISOString(), until: now.toISOString() } };
}

/** User turns automatic once-per-cycle bill fetching on/off for a card. Turning it on schedules the next fetch. */
export async function setAutoFetchConsent(userId: string, cardKey: string, enabled: boolean, now = new Date()): Promise<boolean> {
  const row = await prisma.cardBillCache.findUnique({ where: { userId_cardKey: { userId, cardKey } } });
  if (!row) return false;
  const needsSchedule = enabled && !row.nextFetchAt && row.fetchCount < AUTO_MAX_MISSES;
  await prisma.cardBillCache.update({
    where: { id: row.id },
    data: {
      autoFetchConsent: enabled,
      ...(needsSchedule ? { nextFetchAt: expectedNextBillAt({ billDate: row.billDate, dueDate: row.dueDate }, now) } : {}),
      ...(enabled ? { fetchCount: 0 } : {}),
    },
  });
  return true;
}
