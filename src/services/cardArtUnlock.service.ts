import crypto from "crypto";
import { config } from "../config/env";
import { prisma } from "../config/prisma";
import { CARD_ART_IDS } from "../constants/cardArtIds";
import { CC_BILLERS_MAP } from "../constants/creditCardBillers";
import { mapIssuerToBankId } from "../constants/issuerBankMap";
import { lookupIin } from "./cardIin.service";

/**
 * Card Art unlock without tokenisation. The app sends ONLY the first 6 and last 4 digits
 * (the middle digits and the full number never leave the device). Layers:
 *  1. the card must have a successful Setu bill fetch for this user + last4
 *  2. IIN issuer must match the card's biller bank
 *  3. credit cards only
 *  4. first verified BIN6 is locked to (user, last4)
 *  5. the server decides the allowed art ids and signs a short-lived ticket for them
 */
export type UnlockResult =
  | { ok: true; bankId: string; network: string; allowedArtIds: string[]; ticket: string }
  | { ok: false; status: number; code: string };

const TICKET_TTL_SEC = 15 * 60;
const secret = () => config.jwtUserSecret + ":art-unlock";

const sign = (payload: string) => crypto.createHmac("sha256", secret()).update(payload).digest("base64url");

export function issueTicket(userId: string, last4: string, bankId: string, network: string): string {
  const payload = Buffer.from(JSON.stringify({ u: userId, l: last4, b: bankId, n: network, e: Math.floor(Date.now() / 1000) + TICKET_TTL_SEC })).toString("base64url");
  return `${payload}.${sign(payload)}`;
}

export function verifyTicket(ticket: unknown, userId: string): { last4: string; bankId: string; network: string } | null {
  if (typeof ticket !== "string" || ticket.length > 600) return null;
  const [payload, sig] = ticket.split(".");
  if (!payload || !sig) return null;
  const expected = sign(payload);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const p = JSON.parse(Buffer.from(payload, "base64url").toString());
    if (p.u !== userId || typeof p.e !== "number" || p.e < Date.now() / 1000) return null;
    return { last4: p.l, bankId: p.b, network: p.n };
  } catch {
    return null;
  }
}

/**
 * Accounts that may unlock Card Art without a fetched bill: every account outside production (local / staging
 * testing), the store-reviewer login, and numbers listed in ART_UNLOCK_BILL_GATE_BYPASS_PHONES (comma separated).
 * Real users in production always need a successful bill fetch first.
 */
export async function billGateBypassed(userId: string): Promise<boolean> {
  if (!config.isProduction) return true;
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { phone: true } }).catch(() => null);
  const last10 = String(user?.phone || "").replace(/\D/g, "").slice(-10);
  if (!last10) return false;
  const list = (process.env.ART_UNLOCK_BILL_GATE_BYPASS_PHONES ?? "9407358891,7990318345,8989693739,8488885653,9000090001").split(",").map((x) => x.replace(/\D/g, "").slice(-10)).filter(Boolean);
  if (list.includes(last10)) return true;
  const reviewer = String(process.env.REVIEWER_LOGIN_PHONE || "").replace(/\D/g, "").slice(-10);
  return process.env.REVIEWER_LOGIN_ENABLED === "true" && !!reviewer && reviewer === last10;
}

export const allowedArtIdsFor = (bankId: string): string[] => bankId === "*" ? [...CARD_ART_IDS] : CARD_ART_IDS.filter((id) => id.startsWith(`${bankId}_`));

export async function verifyArtUnlock(userId: string, bin6: unknown, last4: unknown): Promise<UnlockResult> {
  if (typeof bin6 !== "string" || !/^\d{6,8}$/.test(bin6) || typeof last4 !== "string" || !/^\d{4}$/.test(last4)) {
    return { ok: false, status: 400, code: "INVALID_INPUT" };
  }
  // 1. bill fetch must have succeeded for this card (test / reviewer accounts are exempt, see billGateBypassed)
  const bypass = await billGateBypassed(userId);
  const bill = await prisma.cardBillCache.findFirst({
    where: { userId, last4, lastFetchedAt: { not: null } },
    orderBy: { lastFetchedAt: "desc" },
  });
  if (!bill && !bypass) return { ok: false, status: 403, code: "BILL_NOT_VERIFIED" };

  const r = await lookupIin(bin6, userId);
  if (r.status === "not_found") return { ok: false, status: 404, code: "IIN_NOT_FOUND" };
  if (r.status === "unavailable") return { ok: false, status: 503, code: "IIN_UNAVAILABLE" };
  const info = r.info;

  // 3. credit cards only
  if (!bypass && String(info.type || "").toLowerCase() !== "credit") return { ok: false, status: 422, code: "NOT_CREDIT_CARD" };

  // 2. issuer must match the bank of the card whose bill was fetched
  // Exempt (test / reviewer) accounts often use sandbox BINs from unmapped issuers: fall back to the bill bank, else any art.
  const mappedBankId = mapIssuerToBankId(info.issuerCode, info.issuerName);
  const billerName = bill ? CC_BILLERS_MAP[bill.billerId]?.name : undefined;
  const billBank = billerName ? mapIssuerToBankId(null, billerName) : null;
  const bankId = mappedBankId ?? (bypass ? billBank ?? "*" : null);
  if (!bankId) return { ok: false, status: 422, code: "BANK_UNSUPPORTED" };
  if (!bypass && billBank && billBank !== bankId) return { ok: false, status: 422, code: "BANK_MISMATCH" };

  // 4. lock to the first verified BIN6
  const locked = await prisma.cardArtUnlock.findUnique({ where: { userId_last4: { userId, last4 } } });
  if (locked && !(locked.bin6.startsWith(bin6) || bin6.startsWith(locked.bin6))) return { ok: false, status: 409, code: "BIN_MISMATCH" };
  if (!locked) {
    await prisma.cardArtUnlock.create({ data: { userId, last4, bin6, bankId, network: String(info.network) } });
  }

  // 5. server decides the art, ticket binds the choice
  return {
    ok: true,
    bankId,
    network: String(info.network),
    allowedArtIds: allowedArtIdsFor(bankId),
    ticket: issueTicket(userId, last4, bankId, String(info.network)),
  };
}
