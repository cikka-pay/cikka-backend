import { config } from "../config/env";
import { prisma } from "../config/prisma";
import { BANK_DISPLAY, TEST_CARD_PREFIX_TO_BANK, mapIssuerToBankId } from "../constants/issuerBankMap";

/**
 * Razorpay IIN (BIN) lookup. Card Art ONLY: never part of any payment path.
 * Only the 6-8 digit IIN is ever handled here, never a full card number.
 */

export const IIN_REGEX = /^\d{6,8}$/;
export const SUGGESTION_MIN_COUNT = 2;
export const HIT_TTL_MS = 90 * 24 * 3600_000;
export const NOT_FOUND_TTL_MS = 24 * 3600_000; // short: a newly issued BIN must not stay blocked
const FETCH_TIMEOUT_MS = 5000;
const LRU_MAX = 500;

export type IinNetwork = "VISA" | "MASTERCARD" | "RUPAY" | "AMEX" | "DINERS" | "MAESTRO" | "JCB" | "UNIONPAY" | "UNKNOWN";
export interface IinInfo {
  iin: string;
  network: IinNetwork;
  type: "credit" | "debit" | "prepaid" | "unknown";
  subType: string;
  issuerCode: string | null;
  issuerName: string | null;
  international: boolean;
}
export type IinResult =
  | { status: "ok"; info: IinInfo; source: "RAZORPAY" | "CACHE" | "DEV_MOCK" }
  | { status: "not_found" }
  | { status: "unavailable" };

const NETWORKS: Record<string, IinNetwork> = {
  visa: "VISA", mastercard: "MASTERCARD", mastercardinternational: "MASTERCARD", mc: "MASTERCARD",
  rupay: "RUPAY", americanexpress: "AMEX", amex: "AMEX",
  dinersclub: "DINERS", dinersclubinternational: "DINERS", diners: "DINERS",
  maestro: "MAESTRO", jcb: "JCB", unionpay: "UNIONPAY", chinaunionpay: "UNIONPAY",
};
/** Case, spaces, dashes and dots are ignored ("MasterCard", "American Express", "Union Pay" ...). */
export const normalizeNetwork = (n: unknown): IinNetwork =>
  NETWORKS[String(n || "").toLowerCase().replace(/[^a-z]/g, "")] || "UNKNOWN";
const normalizeType = (t: unknown): IinInfo["type"] => {
  const v = String(t || "").toLowerCase();
  return v === "credit" || v === "debit" || v === "prepaid" ? v : "unknown";
};

export const isValidIin = (v: unknown): v is string => typeof v === "string" && IIN_REGEX.test(v);

// --- in-memory LRU (positive + not_found only; entries carry their own expiry) ---
const lru = new Map<string, { exp: number; val: IinResult }>();
function lruGet(k: string): IinResult | null {
  const e = lru.get(k);
  if (!e) return null;
  if (e.exp < Date.now()) { lru.delete(k); return null; }
  lru.delete(k); lru.set(k, e);
  return e.val;
}
function lruSet(k: string, val: IinResult, ttl: number) {
  lru.delete(k);
  lru.set(k, { exp: Date.now() + Math.min(ttl, 3600_000), val });
  if (lru.size > LRU_MAX) lru.delete(lru.keys().next().value as string);
}
export const _clearIinLru = () => lru.clear();

type Fetched = { kind: "ok"; info: IinInfo; raw: unknown } | { kind: "not_found" } | { kind: "unavailable" };

/** Why the last Razorpay call failed (for logs and the dev-only debug field). Never contains keys or card data. */
let lastFailureReason = "";
export function getLastIinFailureReason(): string {
  return lastFailureReason;
}

async function fetchOnce(iin: string): Promise<Fetched> {
  const key_id = (process.env.RAZORPAY_KEY_ID || config.razorpayKeyId || "").trim();
  const key_secret = (process.env.RAZORPAY_KEY_SECRET || config.razorpayKeySecret || "").trim();
  if (!key_id || !key_secret) {
    lastFailureReason = "no_razorpay_keys_configured";
    return { kind: "unavailable" };
  }
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(`https://api.razorpay.com/v1/iins/${iin}`, {
      headers: { Authorization: "Basic " + Buffer.from(`${key_id}:${key_secret}`).toString("base64") },
      signal: ctrl.signal,
    });
    const body: any = await res.json().catch(() => null);
    if (res.ok && body && typeof body === "object" && !body.error) {
      return {
        kind: "ok",
        raw: body,
        info: {
          iin,
          network: normalizeNetwork(body.network),
          type: normalizeType(body.type),
          subType: String(body.sub_type || "unknown").toLowerCase(),
          issuerCode: body.issuer_code ? String(body.issuer_code).toUpperCase() : null,
          issuerName: body.issuer_name ? String(body.issuer_name) : null,
          international: body.international === true,
        },
      };
    }
    if (res.status === 400 && body?.error?.reason === "iin_does_not_exist") return { kind: "not_found" };
    const e = body?.error || {};
    lastFailureReason = `http_${res.status} code=${e.code || "-"} reason=${e.reason || "-"} desc=${String(e.description || "").slice(0, 120)}`;
    return { kind: "unavailable" };
  } catch (err: any) {
    lastFailureReason = err?.name === "AbortError" ? "timeout" : `network_error: ${String(err?.message || err).slice(0, 120)}`;
    return { kind: "unavailable" };
  } finally {
    clearTimeout(t);
  }
}

/** GET /v1/iins/{iin}: 6-8 digits, 5s timeout, at most one retry (only on unavailable). */
export async function fetchIin(iin: string): Promise<Fetched> {
  if (!isValidIin(iin)) return { kind: "unavailable" };
  let r = await fetchOnce(iin);
  if (r.kind === "unavailable") r = await fetchOnce(iin);
  if (r.kind === "unavailable") console.warn(`[CardIIN] razorpay unavailable: ${lastFailureReason}`);
  return r;
}

function devMock(iin: string): IinResult | null {
  // Explicit allowlist: only NODE_ENV development/test enables the mock (a typo like "prod" must NOT).
  const env = String(process.env.NODE_ENV || "").trim();
  if (config.isProduction || (env !== "development" && env !== "test") || iin.length < 8) return null;
  const bankId = TEST_CARD_PREFIX_TO_BANK[iin.slice(0, 8)];
  if (!bankId) return null;
  const d = BANK_DISPLAY[bankId];
  return {
    status: "ok",
    source: "DEV_MOCK",
    info: { iin, network: "VISA", type: "credit", subType: "consumer", issuerCode: d.code, issuerName: d.name, international: false },
  };
}

/**
 * Paid-quota guard for UNCACHED Razorpay calls (per process; with N instances the real ceiling is N x).
 * CARD_IIN_USER_PER_DAY (default 60 upstream calls / user / day), CARD_IIN_GLOBAL_PER_MIN (default 120),
 * CARD_IIN_GLOBAL_PER_DAY (default 5000). Over quota -> "unavailable" (app degrades), never cached.
 */
const envInt = (k: string, d: number) => { const n = parseInt(String(process.env[k] ?? ""), 10); return Number.isFinite(n) && n > 0 ? n : d; };
const quota = { day: 0, dayKey: "", min: 0, minKey: 0, users: new Map<string, number>() };
export const _resetIinQuota = () => { quota.day = 0; quota.dayKey = ""; quota.min = 0; quota.minKey = 0; quota.users.clear(); };
function takeUpstreamQuota(userId?: string): boolean {
  const now = Date.now();
  const dayKey = new Date(now).toISOString().slice(0, 10);
  if (quota.dayKey !== dayKey) { quota.dayKey = dayKey; quota.day = 0; quota.users.clear(); }
  const minKey = Math.floor(now / 60_000);
  if (quota.minKey !== minKey) { quota.minKey = minKey; quota.min = 0; }
  if (quota.day >= envInt("CARD_IIN_GLOBAL_PER_DAY", 5000)) return false;
  if (quota.min >= envInt("CARD_IIN_GLOBAL_PER_MIN", 120)) return false;
  if (userId) {
    const u = quota.users.get(userId) || 0;
    if (u >= envInt("CARD_IIN_USER_PER_DAY", 60)) return false;
    quota.users.set(userId, u + 1);
  }
  quota.day++; quota.min++;
  return true;
}

/** 8-digit IIN first (issuers now use 8-digit BINs); if that exact BIN is unknown, fall back to the 6-digit one. */
export async function lookupIin(iin: string, userId?: string): Promise<IinResult> {
  const r = await lookupIinKey(iin.slice(0, 8), userId);
  if (r.status === "not_found" && iin.length >= 8) return lookupIinKey(iin.slice(0, 6), userId);
  return r;
}

async function lookupIinKey(iin: string, userId?: string): Promise<IinResult> {
  const mock = devMock(iin);
  if (mock) return mock;
  const key = iin;

  const mem = lruGet(key);
  if (mem) return mem;

  try {
    const row = await prisma.cardIinCache.findUnique({ where: { iin: key } });
    if (row) {
      const age = Date.now() - row.fetchedAt.getTime();
      if (row.notFound && age < NOT_FOUND_TTL_MS) {
        const v: IinResult = { status: "not_found" };
        lruSet(key, v, NOT_FOUND_TTL_MS - age);
        return v;
      }
      if (!row.notFound && age < HIT_TTL_MS) {
        const v: IinResult = {
          status: "ok",
          source: "CACHE",
          info: {
            iin: key,
            network: row.network as IinNetwork,
            type: normalizeType(row.type),
            subType: row.subType,
            issuerCode: row.issuerCode,
            issuerName: row.issuerName,
            international: row.international,
          },
        };
        lruSet(key, v, HIT_TTL_MS - age);
        return v;
      }
    }
  } catch {
    // cache read failure: fall through to Razorpay
  }

  if (!takeUpstreamQuota(userId)) {
    console.warn("[CardIIN] upstream quota reached");
    return { status: "unavailable" };
  }
  const f = await fetchIin(key);
  if (f.kind === "unavailable") return { status: "unavailable" }; // never cached
  try {
    const data =
      f.kind === "ok"
        ? { network: f.info.network, type: f.info.type, subType: f.info.subType, issuerCode: f.info.issuerCode, issuerName: f.info.issuerName, international: f.info.international, raw: f.raw as any, notFound: false, fetchedAt: new Date() }
        : { network: "UNKNOWN", type: "unknown", subType: "unknown", issuerCode: null, issuerName: null, international: false, raw: undefined, notFound: true, fetchedAt: new Date() };
    await prisma.cardIinCache.upsert({ where: { iin: key }, create: { iin: key, ...data }, update: data });
  } catch {
    // cache write failure is non-fatal
  }
  if (f.kind === "not_found") {
    const v: IinResult = { status: "not_found" };
    lruSet(key, v, NOT_FOUND_TTL_MS);
    return v;
  }
  const v: IinResult = { status: "ok", source: "RAZORPAY", info: f.info };
  lruSet(key, v, HIT_TTL_MS);
  return v;
}

export { mapIssuerToBankId };

// --- crowd-sourced variant suggestions ---
export async function getSuggestions(iin: string): Promise<Array<{ artId: string; count: number }>> {
  try {
    const rows = await prisma.cardVariantChoice.findMany({
      where: { iin: iin.slice(0, 8), count: { gte: SUGGESTION_MIN_COUNT } },
      orderBy: { count: "desc" },
      take: 3,
    });
    return rows.map((r) => ({ artId: r.artId, count: r.count }));
  } catch {
    return [];
  }
}

/** One choice per (user, iin): first pick +1; changing pick moves the vote; same pick is a no-op. */
export async function recordVariantChoice(userId: string, iin: string, artId: string): Promise<void> {
  const key = iin.slice(0, 8);
  await prisma.$transaction(async (tx) => {
    const prev = await tx.cardVariantChoiceUser.findUnique({ where: { userId_iin: { userId, iin: key } } });
    if (prev && prev.artId === artId) return;
    if (prev) {
      await tx.cardVariantChoice.updateMany({ where: { iin: key, artId: prev.artId, count: { gt: 0 } }, data: { count: { decrement: 1 } } });
    }
    await tx.cardVariantChoice.upsert({
      where: { iin_artId: { iin: key, artId } },
      create: { iin: key, artId, count: 1 },
      update: { count: { increment: 1 } },
    });
    await tx.cardVariantChoiceUser.upsert({
      where: { userId_iin: { userId, iin: key } },
      create: { userId, iin: key, artId },
      update: { artId, updatedAt: new Date() },
    });
  });
}
