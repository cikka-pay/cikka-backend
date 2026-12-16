/**
 * KYC lifecycle: app submission → batch → (export) → TRACES result → verified / action required
 * → joiner bonus (₹50 cashback + 300 CI Points, exactly once) → in-app notification.
 */
import crypto from "crypto";
import { prisma } from "../config/prisma";
import { WalletTxType } from "../generated/prisma/client";
import { walletService } from "../services/wallet.service";
import { createUserNotificationSafely } from "../utils/userNotifications";
import { maskPan } from "../utils/panValidation";
import { ensureBatchAt } from "./batch";
import { formatMultiplier, grantRewardBoostIfEligible } from "../services/profileCompletion.service";
import { detectColumns, mapTracesStatus, OUTCOME_REASON, parseCsv, TracesOutcome } from "./tracesCsv";

export const JOINER_BONUS_PAISE = 5000; // ₹50
export const JOINER_BONUS_POINTS = 300; // 300 CI Points (worth ₹50 at 6 CI = ₹1)
export const MAX_PAN_ATTEMPTS = 3;

export class PanAttemptsExhaustedError extends Error {
  constructor() {
    super("PAN_ATTEMPTS_EXHAUSTED");
    this.name = "PanAttemptsExhaustedError";
  }
}

export type SubmissionStatus = "NAME_PENDING" | "PENDING_REVIEW" | "REVIEWED" | "EXPORTED" | "VERIFIED" | "ACTION_REQUIRED" | "REJECTED";

const pad = (n: number) => String(n).padStart(2, "0");
export const formatDob = (d: Date) => `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}`;
export const maskPhone = (p?: string | null) => {
  const digits = String(p || "").replace(/\D/g, "").slice(-10);
  return digits.length === 10 ? `+91 ${digits.slice(0, 2)}XXXXXX${digits.slice(8)}` : null;
};

/* ─────────────── app side: record a submission ─────────────── */

export async function recordPanSubmission(input: {
  userId: string;
  firstName: string;
  lastName: string;
  dateOfBirth: Date;
  pan: string;
  panHash: string;
  riskFlag: boolean;
  riskReasons: string[];
}) {
  const now = new Date();

  // Same PAN re-submitted (e.g. user went back and corrected the DOB): update the open submission
  // instead of creating a duplicate row. Once ops has exported/decided it, it's left untouched.
  const open = await prisma.panSubmission.findFirst({
    where: { userId: input.userId, panHash: input.panHash, status: { in: ["NAME_PENDING", "PENDING_REVIEW", "REVIEWED"] } },
    orderBy: { submittedAt: "desc" },
  });
  if (open) {
    const updated = await prisma.panSubmission.update({
      where: { id: open.id },
      data: {
        dateOfBirth: input.dateOfBirth,
        riskFlag: input.riskFlag,
        riskReasons: input.riskReasons.length ? input.riskReasons : undefined,
        ...(input.lastName ? { firstName: input.firstName, lastName: input.lastName } : {}),
      },
    });
    await prisma.user.update({ where: { id: input.userId }, data: { kycStatus: "pending", kycReason: null } });
    return updated;
  }

  const previous = await prisma.panSubmission.count({ where: { userId: input.userId } });
  if (previous >= MAX_PAN_ATTEMPTS) {
    throw new PanAttemptsExhaustedError();
  }
  const batchId = await ensureBatchAt(now);
  const submission = await prisma.panSubmission.create({
    data: {
      userId: input.userId,
      batchId,
      attempt: previous + 1,
      firstName: input.firstName,
      lastName: input.lastName,
      // No name yet (PAN + DOB only): wait for the cardholder name from the first card bill fetch.
      status: input.lastName ? "PENDING_REVIEW" : "NAME_PENDING",
      dateOfBirth: input.dateOfBirth,
      pan: input.pan,
      panHash: input.panHash,
      panMasked: maskPan(input.pan),
      riskFlag: input.riskFlag,
      riskReasons: input.riskReasons.length ? input.riskReasons : undefined,
      submittedAt: now,
    },
  });
  await prisma.user.update({ where: { id: input.userId }, data: { kycStatus: "pending", kycReason: null } });
  return submission;
}

/** How many PAN attempts the user has left (only counts once they've been asked to re-submit). */
export async function remainingAttempts(userId: string): Promise<number> {
  const used = await prisma.panSubmission.count({ where: { userId } });
  return Math.max(0, MAX_PAN_ATTEMPTS - used);
}

/* ─────────────── bonus ─────────────── */

/**
 * Credits ₹50 + 300 CI once per user, only when TRACES has verified the PAN (and the name from
 * the card) AND the user has completed their profile (email, Aadhaar, address). Called from both
 * sides — a TRACES result and a profile save — so whichever finishes last pays it.
 * Safe to call repeatedly: each ledger entry has a fixed idempotency key and
 * `joinerBonusCreditedAt` is only set after both succeed. Also grants the one-time reward boost.
 */
export async function creditJoinerBonus(userId: string): Promise<boolean> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { joinerBonusCreditedAt: true, kycStatus: true, profileCompletedAt: true, referredById: true },
  });
  if (!user || !user.profileCompletedAt) return false;
  const kycVerified = user.kycStatus === "verified";
  // Everyone else needs TRACES-verified KYC. A friend who joined with a referral code gets this same
  // ₹50 + 300 CI as soon as the profile update is complete — NO PAN/KYC needed (referral T&C).
  // Same idempotency keys, so verifying KYC later never pays it a second time.
  const referredWithoutKyc = !kycVerified && Boolean(user.referredById);
  if (!kycVerified && !referredWithoutKyc) return false;
  await grantRewardBoostIfEligible(userId); // boost itself still needs verified KYC
  if (user.joinerBonusCreditedAt) {
    // KYC verified after a referral payout: mark the PAN submission's bonus as settled (no new credit).
    if (kycVerified) {
      await prisma.panSubmission.updateMany({
        where: { userId, status: "VERIFIED", bonusCreditedAt: null },
        data: { bonusCreditedAt: user.joinerBonusCreditedAt },
      });
    }
    return false;
  }

  await walletService.creditCash(userId, JOINER_BONUS_PAISE, WalletTxType.EARN_CASHBACK, {
    idempotencyKey: `JOINER_BONUS_CASH:${userId}`,
    description: referredWithoutKyc
      ? "Referral welcome bonus — profile complete"
      : "Profile complete & KYC verified — joining cashback",
    skipNotification: true,
  });
  // Early test users may already have been paid 300 CI under the previous "referral on KYC" rule.
  const alreadyPaidReferralPoints = referredWithoutKyc
    ? await prisma.loyaltyLedger.findFirst({
        where: { idempotencyKey: `EARN_REFERRAL_WELCOME:${userId}` },
        select: { id: true },
      })
    : null;
  if (!alreadyPaidReferralPoints) {
    await walletService.creditPoints(userId, JOINER_BONUS_POINTS, WalletTxType.EARN_SIGNUP, {
      idempotencyKey: `JOINER_BONUS_POINTS:${userId}`,
      description: referredWithoutKyc ? "Referral welcome bonus — profile complete" : "Profile complete & KYC verified — Welcome Bonus",
      skipNotification: true,
    });
  }

  // Only the first caller to flip the flag sends the notification.
  const flipped = await prisma.user.updateMany({
    where: { id: userId, joinerBonusCreditedAt: null },
    data: { joinerBonusCreditedAt: new Date() },
  });
  if (flipped.count === 1) {
    await prisma.panSubmission.updateMany({
      where: { userId, status: "VERIFIED", bonusCreditedAt: null },
      data: { bonusCreditedAt: new Date() },
    });
    await createUserNotificationSafely({
      userId,
      category: "rewards",
      title: "Your welcome bonus is here 🎉",
      body: referredWithoutKyc
        ? `Your profile is complete. ₹${JOINER_BONUS_PAISE / 100} cashback and ${JOINER_BONUS_POINTS} CI Points have been credited as your referral welcome bonus.`
        : `Your profile is complete and KYC verified. ₹${JOINER_BONUS_PAISE / 100} cashback and ${JOINER_BONUS_POINTS} CI Points have been credited, plus a ${formatMultiplier()} boost on your next Cikka Pay or Cikka Mall transaction.`,
      screen: "wallet",
      actionLabel: "View wallet",
      metadata: { type: referredWithoutKyc ? "REFERRAL_WELCOME" : "KYC_VERIFIED" },
    });
  }
  return flipped.count === 1;
}

/** Retries bonuses for verified users whose credit didn't finish (e.g. a crash mid-way). */
export async function sweepPendingBonuses(limit = 200): Promise<number> {
  const users = await prisma.user.findMany({
    where: { kycStatus: "verified", profileCompletedAt: { not: null }, joinerBonusCreditedAt: null },
    select: { id: true },
    take: limit,
  });
  let n = 0;
  for (const u of users) {
    try {
      if (await creditJoinerBonus(u.id)) n++;
    } catch (err: any) {
      console.error(`[KYC] bonus retry failed for ${u.id}: ${err?.message}`);
    }
  }
  return n;
}

/* ─────────────── apply a result to one submission ─────────────── */

/**
 * Applies a TRACES (or manual) outcome. Guarded so a submission that already reached a final
 * state is never processed twice — re-uploading the same file is a no-op.
 * Returns "applied" | "already" | "superseded".
 */
export async function applyOutcome(
  submissionId: string,
  outcome: TracesOutcome,
  reason: string | null,
  actor: string
): Promise<"applied" | "already" | "superseded"> {
  const sub = await prisma.panSubmission.findUnique({ where: { id: submissionId } });
  if (!sub) return "already";
  if (sub.status === "VERIFIED" || sub.status === "ACTION_REQUIRED" || sub.status === "REJECTED") return "already";

  // A newer submission from the same user replaces this one.
  const newer = await prisma.panSubmission.findFirst({
    where: { userId: sub.userId, submittedAt: { gt: sub.submittedAt } },
    select: { id: true },
  });
  if (newer) return "superseded";

  const now = new Date();
  if (outcome === "VALID") {
    const updated = await prisma.$transaction(async (tx) => {
      const r = await tx.panSubmission.updateMany({
        where: { id: sub.id, status: { notIn: ["VERIFIED", "ACTION_REQUIRED", "REJECTED"] } },
        data: { status: "VERIFIED", tracesResult: "VALID", tracesReason: reason, verifiedAt: now, resultAt: now, reviewedBy: sub.reviewedBy ?? actor },
      });
      if (r.count !== 1) return false;
      await tx.user.update({
        where: { id: sub.userId },
        data: { kycStatus: "verified", kycReason: null, kycVerifiedAt: now, panVerified: true },
      });
      return true;
    });
    if (!updated) return "already";
    try {
      const paid = await creditJoinerBonus(sub.userId);
      if (!paid) {
        const u = await prisma.user.findUnique({ where: { id: sub.userId }, select: { profileCompletedAt: true, joinerBonusCreditedAt: true } });
        if (u && !u.profileCompletedAt && !u.joinerBonusCreditedAt) {
          await createUserNotificationSafely({
            userId: sub.userId,
            category: "rewards",
            title: "Your profile and PAN are verified ✅",
            body: `Complete your profile to get your rewards: ₹${JOINER_BONUS_PAISE / 100} cashback and ${JOINER_BONUS_POINTS} CI Points.`,
            screen: "complete-profile",
            actionLabel: "Complete profile",
            metadata: { type: "KYC_VERIFIED_PROFILE_PENDING" },
          });
        }
      }
    } catch (err: any) {
      // Verified state is committed; the sweep retries the bonus.
      console.error(`[KYC] bonus credit failed for ${sub.userId} (will retry): ${err?.message}`);
    }
    return "applied";
  }

  const userReason = reason || OUTCOME_REASON[outcome as Exclude<TracesOutcome, "VALID">] || OUTCOME_REASON.UNKNOWN;
  const r = await prisma.panSubmission.updateMany({
    where: { id: sub.id, status: { notIn: ["VERIFIED", "ACTION_REQUIRED", "REJECTED"] } },
    data: { status: "ACTION_REQUIRED", tracesResult: outcome, tracesReason: userReason, resultAt: now },
  });
  if (r.count !== 1) return "already";
  await prisma.user.update({ where: { id: sub.userId }, data: { kycStatus: "action_required", kycReason: userReason } });
  const left = await remainingAttempts(sub.userId);
  await createUserNotificationSafely({
    userId: sub.userId,
    category: "account",
    title: "Action needed on your KYC",
    body: left > 0 ? `${userReason} You can update your PAN details in the app.` : userReason,
    metadata: { type: "KYC_ACTION_REQUIRED" },
  });
  return "applied";
}

/* ─────────────── TRACES result import ─────────────── */

export interface ImportSummary {
  rows: number;
  verified: number;
  failed: number;
  unmatched: number;
  alreadyProcessed: number;
  errors: { row: number; message: string }[];
}

export async function importTracesResult(
  csvText: string,
  opts: { batchId?: string | null; actor: string; hashPan: (pan: string) => string }
): Promise<ImportSummary> {
  const table = parseCsv(csvText);
  const summary: ImportSummary = { rows: 0, verified: 0, failed: 0, unmatched: 0, alreadyProcessed: 0, errors: [] };
  if (table.length < 2) {
    summary.errors.push({ row: 0, message: "The file has no data rows." });
    return summary;
  }
  const cols = detectColumns(table[0]);
  if (!cols) {
    summary.errors.push({ row: 1, message: "Couldn't find a PAN column and a Status column in the header row." });
    return summary;
  }

  for (let i = 1; i < table.length; i++) {
    const rowNo = i + 1;
    const row = table[i];
    summary.rows++;
    const pan = String(row[cols.pan] || "").trim().toUpperCase();
    if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(pan)) {
      summary.errors.push({ row: rowNo, message: "Missing or malformed PAN" });
      summary.unmatched++;
      continue;
    }
    const outcome = mapTracesStatus(row[cols.status] || "", cols.remarks >= 0 ? row[cols.remarks] || "" : "");
    if (outcome === "UNKNOWN") {
      summary.errors.push({ row: rowNo, message: `Unrecognised status "${String(row[cols.status] || "").slice(0, 40)}" — left for manual review` });
      summary.unmatched++;
      continue;
    }

    // Match by submission id if the file carries it, otherwise by PAN hash (latest open submission).
    const subId = cols.submissionId >= 0 ? String(row[cols.submissionId] || "").trim() : "";
    const panHash = opts.hashPan(pan);
    const where: any = subId
      ? { id: subId, panHash }
      : { panHash, ...(opts.batchId ? { batchId: opts.batchId } : {}) };
    const sub = await prisma.panSubmission.findFirst({ where, orderBy: { submittedAt: "desc" } });
    if (!sub) {
      summary.unmatched++;
      summary.errors.push({ row: rowNo, message: "No matching submission for this PAN" + (opts.batchId ? " in the selected batch" : "") });
      continue;
    }

    const reason = cols.remarks >= 0 ? String(row[cols.remarks] || "").trim().slice(0, 300) || null : null;
    try {
      const res = await applyOutcome(sub.id, outcome, outcome === "VALID" ? reason : null, opts.actor);
      if (res === "applied") {
        if (outcome === "VALID") summary.verified++;
        else summary.failed++;
      } else summary.alreadyProcessed++;
    } catch (err: any) {
      summary.errors.push({ row: rowNo, message: `Failed to apply: ${err?.message || "error"}` });
    }
  }
  return summary;
}

export const sha256Hex = (buf: Buffer | string) => crypto.createHash("sha256").update(buf).digest("hex");

/* ─────────────── name from the first card bill fetch ─────────────── */

/** "RAHUL KUMAR SHARMA" → { firstName: "Rahul Kumar", lastName: "Sharma" }. Last word = surname. */
export function splitCardholderName(raw: string): { firstName: string; lastName: string } | null {
  const cleaned = String(raw || "")
    .replace(/^(MR|MRS|MS|MISS|DR|SHRI|SMT)\.?\s+/i, "")
    .replace(/[^A-Za-z .'-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  const title = (w: string) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
  const parts = cleaned.split(" ").map(title);
  if (parts.length === 1) return { firstName: parts[0], lastName: parts[0] };
  return { firstName: parts.slice(0, -1).join(" "), lastName: parts[parts.length - 1] };
}

/**
 * Reads the cardholder name returned by the (unchanged) card bill fetch and attaches it to a
 * PAN submission that is still waiting for a name. Read-only with respect to the bill fetch;
 * callers must swallow errors so the fetch is never affected.
 */
export async function attachNameFromCardBill(userId: string, customerName?: string | null): Promise<boolean> {
  if (!customerName) return false;
  const pending = await prisma.panSubmission.findFirst({
    where: { userId, status: "NAME_PENDING" },
    orderBy: { submittedAt: "desc" },
    select: { id: true, pan: true, riskReasons: true },
  });
  if (!pending) return false;
  const name = splitCardholderName(customerName);
  if (!name) return false;

  const reasons = Array.isArray(pending.riskReasons) ? (pending.riskReasons as string[]) : [];
  // PAN rule: 5th character = surname initial. A mismatch is flagged for review, never blocked.
  const pan = String(pending.pan || "").toUpperCase();
  if (pan.length === 10 && pan[4] !== name.lastName[0].toUpperCase() && !reasons.includes("NAME_INITIAL_MISMATCH")) {
    reasons.push("NAME_INITIAL_MISMATCH");
  }

  await prisma.panSubmission.update({
    where: { id: pending.id },
    data: {
      firstName: name.firstName,
      lastName: name.lastName,
      status: "PENDING_REVIEW",
      riskFlag: reasons.length > 0,
      riskReasons: reasons.length ? reasons : undefined,
    },
  });
  await prisma.user.update({
    where: { id: userId },
    data: { firstName: name.firstName, lastName: name.lastName, name: `${name.firstName} ${name.lastName}` },
  });
  return true;
}
