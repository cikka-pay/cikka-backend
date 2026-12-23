/**
 * Account deletion (public web flow at cikka.club/delete-account).
 *
 *   OTP verified -> request (status shown, user confirms) -> 14-day grace -> purge
 *
 * Grace period: the account is locked (no login, no API access) so points / balance can't be
 * spent, but in-flight orders keep being fulfilled. The user can cancel any time before the purge
 * by verifying their number again on the same page.
 *
 * Purge: personal data is deleted / anonymised, CI Points and cash balances are forfeited, and
 * records we must keep (orders, payments, wallet ledger, KYC) stay linked to the anonymised
 * `users` row. A purge is postponed while orders or returns are still in flight.
 *
 * The OTP here is deliberately NOT the login OTP: login currently accepts a fixed code, which
 * would let anyone delete anyone's account.
 */
import crypto from "crypto";
import jwt from "jsonwebtoken";
import { prisma } from "../config/prisma";
import { config } from "../config/env";
import { otpService } from "../external";
import { normalizePhone } from "../utils/phone";
import { generateOtp } from "./auth.service";
import { Prisma } from "../generated/prisma/client";
import { applyEntryTx } from "./wallet.service";
import { maskPhone } from "./profileCompletion.service";
import { redactPii } from "../utils/logSafe";

export const DELETION_GRACE_DAYS = 14;
const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const TOKEN_TTL = "20m";
const DAY_MS = 24 * 60 * 60 * 1000;

/** Order statuses that still need fulfilment — the purge waits for these to finish. */
const IN_FLIGHT_ORDER_STATUSES = ["PENDING", "PACKED", "SHIPPED", "EXCHANGE"] as const;
const OPEN_RETURN_STATUSES = ["REQUESTED", "APPROVED"] as const;

export class DeletionError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

// ── OTP + token ─────────────────────────────────────────────────────────────────────────────

function baseSecret(): string {
  const s = process.env.JWT_USER_SECRET || process.env.JWT_CUSTOMER_SECRET || process.env.JWT_SECRET || config.jwtUserSecret;
  if (!s) throw new Error("JWT secret is not set");
  return s;
}
/** Derived secret: a deletion token can never be accepted as a login token (and vice versa). */
function tokenSecret(): string {
  return crypto.createHmac("sha256", baseSecret()).update("account-deletion-token").digest("hex");
}
function hashCode(phone: string, code: string): string {
  return crypto.createHmac("sha256", baseSecret()).update(`account-deletion-otp:${phone}:${code}`).digest("hex");
}

function signDeletionToken(userId: string): string {
  return jwt.sign({ sub: userId, purpose: "account-deletion" }, tokenSecret(), { expiresIn: TOKEN_TTL } as jwt.SignOptions);
}

export function verifyDeletionToken(token: string): string {
  try {
    const p = jwt.verify(token, tokenSecret()) as jwt.JwtPayload;
    if (p.purpose !== "account-deletion" || !p.sub) throw new Error("bad purpose");
    return String(p.sub);
  } catch {
    throw new DeletionError("Your verification expired. Please verify your number again.", 401);
  }
}

async function findLiveUserByPhone(phone: string) {
  const user = await prisma.user.findUnique({
    where: { phone },
    select: { id: true, phone: true, deletedAt: true },
  });
  return user && !user.deletedAt ? user : null;
}

/**
 * Sends an OTP when the number belongs to an account. The response is identical either way so the
 * page can't be used to check which numbers are registered.
 */
/** Test number 1111111111 (OTP 111111). Never active in production. */
const DEV_BYPASS_OTP = "111111";
function isDevBypassPhone(phone: string): boolean {
  return !config.isProduction && phone.replace(/\D/g, "").endsWith("1111111111");
}

export async function sendDeletionOtp(phoneRaw: string): Promise<void> {
  const { phone } = normalizePhone(phoneRaw);

  if (isDevBypassPhone(phone)) {
    // Make sure the test account exists, then issue a fixed OTP. No SMS is sent.
    await prisma.user.upsert({ where: { phone }, update: {}, create: { phone, phoneVerified: true, name: "Dev Test User" } });
    await prisma.accountDeletionOtp.create({
      data: { phone, codeHash: hashCode(phone, DEV_BYPASS_OTP), expiresAt: new Date(Date.now() + OTP_TTL_MS) },
    });
    console.log(`[account-deletion] DEV bypass OTP issued for ${maskPhone(phone)}: ${DEV_BYPASS_OTP}`);
    return;
  }

  const user = await findLiveUserByPhone(phone);
  if (!user) return;
  // The stub OTP service only logs the code; in production that would silently send nothing.
  if (config.isProduction && process.env.EXTERNAL_SERVICES_MODE !== "real") {
    throw new DeletionError("SMS is not configured. Please contact support@cikka.club.", 503);
  }

  const code = generateOtp(6);
  await prisma.accountDeletionOtp.create({
    data: { phone, codeHash: hashCode(phone, code), expiresAt: new Date(Date.now() + OTP_TTL_MS) },
  });
  // Housekeeping: drop this phone's expired / used codes.
  await prisma.accountDeletionOtp
    .deleteMany({ where: { phone, OR: [{ expiresAt: { lt: new Date() } }, { usedAt: { not: null } }] } })
    .catch(() => {});

  try {
    await otpService.sendSms(phone, code, "delete_account");
  } catch (err: any) {
    // Don't leave a live code behind that the user never received, and don't leak gateway details.
    await prisma.accountDeletionOtp.deleteMany({ where: { phone, codeHash: hashCode(phone, code) } }).catch(() => {});
    console.error("[account-deletion] OTP SMS failed:", redactPii(err?.message || err));
    throw new DeletionError("We couldn't send the OTP right now. Please try again in a few minutes.", 502);
  }
}

export async function verifyDeletionOtp(phoneRaw: string, code: string) {
  const { phone } = normalizePhone(phoneRaw);
  const invalid = new DeletionError("Invalid or expired OTP.");

  const rec = await prisma.accountDeletionOtp.findFirst({
    where: { phone, usedAt: null, expiresAt: { gt: new Date() } },
    orderBy: { createdAt: "desc" },
  });
  if (!rec || rec.attempts >= OTP_MAX_ATTEMPTS) throw invalid;

  const a = Buffer.from(rec.codeHash, "hex");
  const b = Buffer.from(hashCode(phone, String(code).trim()), "hex");
  const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
  if (!ok) {
    await prisma.accountDeletionOtp.update({ where: { id: rec.id }, data: { attempts: { increment: 1 } } });
    throw invalid;
  }
  await prisma.accountDeletionOtp.update({ where: { id: rec.id }, data: { usedAt: new Date() } });

  const user = await findLiveUserByPhone(phone);
  if (!user) throw invalid;
  return { token: signDeletionToken(user.id), ...(await getDeletionSummary(user.id)) };
}

// ── Summary (what the web page shows) ───────────────────────────────────────────────────────

export async function getDeletionSummary(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      phone: true, name: true, deletionRequestedAt: true, deletionScheduledFor: true, deletedAt: true,
      wallet: { select: { ciPoints: true, mainCiPoints: true, cashPaise: true, mainCashPaise: true } },
    },
  });
  if (!user || user.deletedAt) throw new DeletionError("Account not found.", 404);

  const [addresses, savedCards, activeVouchers, inFlightOrders, openReturns] = await Promise.all([
    prisma.userAddress.count({ where: { userId } }),
    prisma.userSavedCard.count({ where: { userId } }),
    prisma.userVoucher.count({ where: { userId, status: "ACTIVE" } }),
    prisma.order.count({ where: { userId, status: { in: [...IN_FLIGHT_ORDER_STATUSES] } } }),
    prisma.return.count({ where: { order: { userId }, status: { in: [...OPEN_RETURN_STATUSES] } } }),
  ]);

  const w = user.wallet;
  return {
    phoneMasked: maskPhone(user.phone),
    name: user.name,
    graceDays: DELETION_GRACE_DAYS,
    pending: user.deletionScheduledFor
      ? { requestedAt: user.deletionRequestedAt, scheduledFor: user.deletionScheduledFor }
      : null,
    data: {
      ciPoints: (w?.ciPoints ?? 0) + (w?.mainCiPoints ?? 0),
      cashbackPaise: (w?.cashPaise ?? 0) + (w?.mainCashPaise ?? 0),
      addresses,
      savedCards,
      activeVouchers,
      inFlightOrders,
      openReturns,
    },
  };
}

// ── Request / cancel ────────────────────────────────────────────────────────────────────────

export async function requestDeletion(userId: string) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, deletedAt: true, deletionScheduledFor: true } });
  if (!user || user.deletedAt) throw new DeletionError("Account not found.", 404);
  if (user.deletionScheduledFor) return getDeletionSummary(userId); // idempotent

  const now = new Date();
  await prisma.user.update({
    where: { id: userId },
    data: { deletionRequestedAt: now, deletionScheduledFor: new Date(now.getTime() + DELETION_GRACE_DAYS * DAY_MS) },
  });
  // Stop pushes straight away; sessions are cut by requireUserAuth (see deletionGuard).
  await prisma.userPushToken.updateMany({ where: { userId }, data: { isActive: false } }).catch(() => {});
  invalidateDeletionGuard(userId);
  console.log(`[account-deletion] requested user=${userId} scheduledFor=+${DELETION_GRACE_DAYS}d`);
  return getDeletionSummary(userId);
}

export async function cancelDeletion(userId: string) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { deletedAt: true, deletionScheduledFor: true } });
  if (!user || user.deletedAt) throw new DeletionError("Account not found.", 404);
  if (user.deletionScheduledFor) {
    await prisma.user.update({ where: { id: userId }, data: { deletionRequestedAt: null, deletionScheduledFor: null } });
    await prisma.userPushToken.updateMany({ where: { userId }, data: { isActive: true } }).catch(() => {});
    invalidateDeletionGuard(userId);
    console.log(`[account-deletion] cancelled user=${userId}`);
  }
  return getDeletionSummary(userId);
}

// ── Guard used by login + requireUserAuth ───────────────────────────────────────────────────

const guardCache = new Map<string, { locked: boolean; at: number }>();
const GUARD_TTL_MS = 30_000;

export function invalidateDeletionGuard(userId: string) {
  guardCache.delete(userId);
}

/** True when the account is in its grace period (or purged): the app must not let it in. */
export async function isAccountLocked(userId: string): Promise<boolean> {
  const hit = guardCache.get(userId);
  if (hit && Date.now() - hit.at < GUARD_TTL_MS) return hit.locked;
  try {
    const u = await prisma.user.findUnique({ where: { id: userId }, select: { deletionScheduledFor: true, deletedAt: true } });
    const locked = Boolean(u && (u.deletionScheduledFor || u.deletedAt));
    guardCache.set(userId, { locked, at: Date.now() });
    if (guardCache.size > 5000) guardCache.clear();
    return locked;
  } catch {
    return false; // fail open: a DB blip must not log everyone out
  }
}

export const ACCOUNT_LOCKED_MESSAGE =
  "This account is scheduled for deletion. To keep it, cancel the deletion at cikka.club/delete-account.";

// ── Purge ───────────────────────────────────────────────────────────────────────────────────

export type PurgeResult = { purged: number; postponed: number; failed: number };

/** Purges every account whose grace period has ended. Safe to re-run; idempotent per user. */
export async function purgeDueAccounts(limit = 50): Promise<PurgeResult> {
  const due = await prisma.user.findMany({
    where: { deletedAt: null, deletionScheduledFor: { lte: new Date() } },
    select: { id: true },
    take: limit,
  });
  const result: PurgeResult = { purged: 0, postponed: 0, failed: 0 };
  for (const { id } of due) {
    try {
      const [orders, returns] = await Promise.all([
        prisma.order.count({ where: { userId: id, status: { in: [...IN_FLIGHT_ORDER_STATUSES] } } }),
        prisma.return.count({ where: { order: { userId: id }, status: { in: [...OPEN_RETURN_STATUSES] } } }),
      ]);
      if (orders > 0 || returns > 0) {
        result.postponed++; // retried on the next sweep, once delivery / the return settles
        continue;
      }
      await purgeUser(id);
      result.purged++;
    } catch (err: any) {
      result.failed++;
      console.error(`[account-deletion] purge failed user=${id}:`, redactPii(err?.message || err));
    }
  }
  return result;
}

async function purgeUser(userId: string) {
  await prisma.$transaction(async (tx) => {
    // 1. Forfeit balances through the ledger so the audit trail balances to zero.
    const w = await tx.userWallet.findUnique({ where: { userId } });
    if (w) {
      const legs: Array<{ pool: "WALLET" | "MAIN"; pts: number; cash: number }> = [
        { pool: "WALLET", pts: w.ciPoints, cash: w.cashPaise },
        { pool: "MAIN", pts: w.mainCiPoints, cash: w.mainCashPaise },
      ];
      for (const { pool, pts, cash } of legs) {
        if (pts > 0) {
          await applyEntryTx(tx, {
            userId, txType: "DEBIT_ADMIN", pointsDelta: -pts, pool,
            idempotencyKey: `ACCOUNT_DELETION:${userId}:${pool}:points`,
            description: "Forfeited on account deletion",
          });
        }
        if (cash > 0) {
          await applyEntryTx(tx, {
            userId, txType: "DEBIT_ADMIN", cashPaiseDelta: -cash, pool,
            idempotencyKey: `ACCOUNT_DELETION:${userId}:${pool}:cash`,
            description: "Forfeited on account deletion",
          });
        }
      }
    }

    // 2. Delete personal data we have no reason to keep.
    await tx.userAddress.deleteMany({ where: { userId } });
    await tx.userSavedCard.deleteMany({ where: { userId } });
    await tx.userPushToken.deleteMany({ where: { userId } });
    await tx.userNotification.deleteMany({ where: { userId } });
    await tx.userActivityEvent.deleteMany({ where: { userId } });
    await tx.userVoucher.deleteMany({ where: { userId } });
    await tx.productReview.updateMany({ where: { userId }, data: { userName: "Deleted user", userPhone: null } });

    // 3. Anonymise the account row. Orders, payments, the wallet ledger and KYC records stay
    //    linked to it (statutory retention) but no longer identify the person.
    await tx.user.update({
      where: { id: userId },
      data: {
        phone: `deleted_${userId}`,
        name: null, email: null, profilePic: null,
        firstName: null, lastName: null, dateOfBirth: null,
        panNumber: null, panHash: null, panVerified: false, panRiskFlag: false, panRiskReasons: Prisma.DbNull,
        aadhaarNumber: null, aadhaarHash: null,
        alternatePhone: null, alternatePhoneVerifiedAt: null,
        referralCode: null, referredById: null,
        signupDeviceId: null, signupIp: null,
        ciPoints: 0, cashbackBalance: 0,
        phoneVerified: false,
        deletionScheduledFor: null,
        deletedAt: new Date(),
      },
    });
  }, { timeout: 30_000 });

  invalidateDeletionGuard(userId);
  console.log(`[account-deletion] purged user=${userId}`);
}
