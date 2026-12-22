/**
 * cardBillCache.service.ts — per-card Setu bill cache, fetch ladder, minus-on-payment logic, streak / Primary Card.
 *
 * Fetch is only ever user / card-add initiated (reason ADD_CARD | MANUAL). BACKGROUND is always refused.
 * Pure helpers are exported for unit tests; the DB-facing functions are thin wrappers around them.
 */
import { prisma } from "../config/prisma";
import { Prisma } from "../generated/prisma/client";
import { fetchCardBillService, type FetchCardBillResult } from "./billpaySession.service";
import type { FetchCardBillBody } from "../validations/billpay.validation";

export type FetchReason = "ADD_CARD" | "MANUAL" | "BACKGROUND";
export type EligibilityReason = "OK" | "LOCKED_30_MIN" | "COOLDOWN" | "LADDER_EXHAUSTED" | "DEAD_CARD" | null;

export interface Eligibility {
  canFetch: boolean;
  reason: EligibilityReason;
  nextFetchAt: string | null;
  lockedUntil: string | null;
  fetchCount: number;
  /** Next fetch number on the ladder (fetchCount + 1), capped at 5. */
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
export const LOCK_SECONDS = 1800;
const HOUR = 3600_000;
const DAY = 24 * HOUR;
/** Cooldown after the Nth fetch since last payment (index = N-1). After fetch #5 the ladder is exhausted. */
export const LADDER_COOLDOWN_MS = [24 * HOUR, 72 * HOUR, 5 * DAY, 10 * DAY] as const;
export const LADDER_MAX_FETCHES = 5;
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
  createdAt?: Date;
}

export function cardKeyOf(billerId: string, last4: string): string {
  return `${billerId}:${last4.replace(/\D/g, "").slice(-4)}`;
}

/** Cooldown (ms) before the next manual fetch after `fetchCount` fetches; null = ladder exhausted. */
export function ladderCooldownMs(fetchCount: number): number | null {
  if (fetchCount < 1) return 0;
  if (fetchCount >= LADDER_MAX_FETCHES) return null;
  return LADDER_COOLDOWN_MS[fetchCount - 1];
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

export function evaluateEligibility(c: CacheLike | null, now: Date, reason: FetchReason = "MANUAL"): Eligibility {
  const fetchCount = c?.fetchCount ?? 0;
  const base = { fetchCount, step: Math.min(fetchCount + 1, LADDER_MAX_FETCHES) };
  const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
  if (!c) return { canFetch: true, reason: "OK", nextFetchAt: null, lockedUntil: null, ...base };
  if (reason === "BACKGROUND" && isDeadCard(c, now)) {
    return { canFetch: false, reason: "DEAD_CARD", nextFetchAt: null, lockedUntil: null, ...base };
  }
  if (c.lastFetchedAt) {
    const lockedUntil = new Date(c.lastFetchedAt.getTime() + LOCK_SECONDS * 1000);
    if (lockedUntil > now) {
      return { canFetch: false, reason: "LOCKED_30_MIN", nextFetchAt: iso(c.nextFetchAt), lockedUntil: lockedUntil.toISOString(), ...base };
    }
  }
  if (ladderCooldownMs(fetchCount) === null) {
    return { canFetch: false, reason: "LADDER_EXHAUSTED", nextFetchAt: null, lockedUntil: null, ...base };
  }
  if (c.nextFetchAt && c.nextFetchAt > now) {
    return { canFetch: false, reason: "COOLDOWN", nextFetchAt: iso(c.nextFetchAt), lockedUntil: null, ...base };
  }
  return { canFetch: true, reason: "OK", nextFetchAt: null, lockedUntil: null, ...base };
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
export type PolicyOutcome =
  | { http: 200; result: FetchCardBillResult & Record<string, unknown>; bill: CardBill | null; cached: boolean; eligibility: Eligibility }
  | { http: 429; code: "FETCH_COOLDOWN" | "LADDER_EXHAUSTED"; nextFetchAt: string | null; bill: CardBill | null; eligibility: Eligibility };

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

export async function fetchCardBillWithPolicy(
  userId: string,
  body: FetchCardBillBody & { cardKey?: string; cardId?: string },
  reason: Exclude<FetchReason, "BACKGROUND">,
  deps: { setuFetch?: typeof fetchCardBillService; now?: () => Date } = {}
): Promise<PolicyOutcome> {
  const setuFetch = deps.setuFetch ?? fetchCardBillService;
  const now = (deps.now ?? (() => new Date()))();
  const last4 = body.last4.replace(/\D/g, "").slice(-4);
  // Always derived server-side: a client-chosen key would give every attempt a fresh cooldown row.
  const cardKey = cardKeyOf(body.billerId, last4);
  const where = { userId_cardKey: { userId, cardKey } };

  const existing = await prisma.cardBillCache.findUnique({ where });
  const elig = evaluateEligibility(existing, now, reason);
  const bill = existing ? toCardBill(existing) : null;

  if (!elig.canFetch) {
    if (elig.reason === "LOCKED_30_MIN" && existing) {
      await logFetch(userId, cardKey, reason, "CACHE_HIT");
      return { http: 200, result: legacyFromCache(existing) as any, bill, cached: true, eligibility: elig };
    }
    await logFetch(userId, cardKey, reason, "REFUSED");
    return {
      http: 429,
      code: elig.reason === "LADDER_EXHAUSTED" ? "LADDER_EXHAUSTED" : "FETCH_COOLDOWN",
      nextFetchAt: elig.nextFetchAt,
      bill,
      eligibility: elig,
    };
  }

  // Claim the fetch atomically (one allowed fetch = one Setu session, even under concurrent taps).
  const nextCount = (existing?.fetchCount ?? 0) + 1;
  const cooldown = ladderCooldownMs(nextCount);
  const nextFetchAt = cooldown === null ? null : new Date(now.getTime() + cooldown);
  if (!existing) {
    try {
      await prisma.cardBillCache.create({
        data: { userId, cardKey, cardId: body.cardId ?? null, billerId: body.billerId, last4, fetchCount: 1, nextFetchAt },
      });
    } catch (e: any) {
      if (e?.code !== "P2002") throw e;
      return fetchCardBillWithPolicy(userId, body, reason, deps); // lost the race: re-evaluate
    }
  } else {
    const claimed = await prisma.cardBillCache.updateMany({
      where: { id: existing.id, fetchCount: existing.fetchCount, nextFetchAt: existing.nextFetchAt },
      data: { fetchCount: nextCount, nextFetchAt, ...(body.cardId ? { cardId: body.cardId } : {}) },
    });
    if (claimed.count === 0) return fetchCardBillWithPolicy(userId, body, reason, deps);
  }

  const result = (await setuFetch(userId, body)) as FetchCardBillResult & Record<string, unknown>;
  console.log(`[BillPay] card bill fetch reason=${reason} biller=${body.billerId} status=${result.status}${result.code ? ` code=${result.code}` : ""}`);

  // Our own proxy / Setu setup failed before the issuer was ever asked (not configured, page blocked, no
  // session secret): the user did nothing wrong, so give the attempt back.
  if (result.status === "FAILED" && ["LINK_CREATION_FAILED", "SETU_PAGE_UNAVAILABLE", "NO_SECRET", "INTERNAL_ERROR", "FETCH_INIT_FAILED"].includes(String(result.code))) {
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
  if (result.status === "SUCCESS" || noBill) {
    const amt = noBill ? 0 : parseMoney(result.billAmount);
    await prisma.cardBillCache.update({
      where,
      data: {
        billAmount: amt,
        minDue: noBill ? 0 : parseMoney(result.minDue),
        dueDate: noBill ? null : parseDate(result.dueDate),
        billDate: noBill ? null : parseDate(result.billDate),
        billNumber: noBill ? null : result.billNumber ?? null,
        customerName: result.customerName ?? existing?.customerName ?? null,
        lastFetchedAt: now,
      },
    });
    // Fresh bill: (re)schedule due-date reminders / Golden Hour (best effort, never blocks the fetch).
    void import("./notificationTriggers.service").then((m) => m.scheduleBillNotifications(userId, now)).catch(() => {});
  }
  const after = await prisma.cardBillCache.findUnique({ where });
  return { http: 200, result, bill: after ? toCardBill(after) : null, cached: false, eligibility: evaluateEligibility(after, now, reason) };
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
      eligibility: evaluateEligibility(c, now, "MANUAL"),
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
 * SUCCESS card-bill payment of Rs P: cache.billAmount/minDue -= P (floor 0), lastPaidAt = now, fetchCount = 0
 * (ladder reset), streak updated. Idempotent per transaction id (lastPaidTxnId). No Setu call.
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
        fetchCount: 0, nextFetchAt: null, streakCount: s.streakCount, lastStreakMonth: s.month,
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
