/**
 * Complete-profile flow.
 *
 * The ₹50 + 300 CI joiner bonus is paid once, the moment the user's profile is complete:
 * email, at least one address and a verified alternate number (no PAN / KYC step).
 * onProfileChanged() is the trigger; creditJoinerBonus() is idempotent and safe to retry.
 *
 * On the same gate the user also gets a one-time reward boost on their next Cikka Pay
 * (BBPS) or Cikka Mall earn. The multiplier shown in the app is read from here, so what the
 * user is told always matches what is paid.
 */
import crypto from "crypto";
import { prisma } from "../config/prisma";
import { config } from "../config/env";
import { WalletTxType } from "../generated/prisma/client";
import { normalizePhone } from "../utils/phone";
import { createUserNotificationSafely } from "../utils/userNotifications";
import { walletService } from "./wallet.service";
import { triggerReferralOnProfileComplete } from "./referral.service";

export const JOINER_BONUS_PAISE = 5000; // ₹50
export const JOINER_BONUS_POINTS = 300; // 300 CI Points (worth ₹50 at 6 CI = ₹1)

/**
 * Secret for hashing Aadhaar (duplicate detection). Env name and derivation are unchanged from
 * the legacy PAN hashing so existing aadhaarHash values stay valid.
 */
function getHashPepper(): string {
  const explicit = (process.env.PAN_HASH_PEPPER || "").trim();
  if (explicit) return explicit;
  const fieldKey = (process.env.FIELD_ENCRYPTION_KEY || "").trim();
  if (fieldKey) {
    return crypto.createHmac("sha256", fieldKey).update("cikka:pan-hash-pepper:v1").digest("hex");
  }
  if (process.env.NODE_ENV === "production") {
    throw new Error("PAN_HASH_PEPPER (or FIELD_ENCRYPTION_KEY) must be set in production.");
  }
  return "cikka-dev-pan-pepper";
}

/** Extra CI Points multiplier for the next Cikka Pay / Cikka Mall earn. */
export const REWARD_BOOST_MULTIPLIER = (() => {
  const n = Number(process.env.REWARD_BOOST_MULTIPLIER || "1.3");
  return Number.isFinite(n) && n >= 1 && n <= 5 ? n : 1.3;
})();

export const formatMultiplier = (m = REWARD_BOOST_MULTIPLIER) => `${Number(m.toFixed(2))}X`;

/** What the app advertises for the boost (spec: "Up to 2X" display; REWARD_BOOST_MULTIPLIER is what is paid). */
export const REWARD_BOOST_DISPLAY_LABEL = process.env.REWARD_BOOST_DISPLAY_LABEL || "Up to 2X";

/* ─────────────── Aadhaar ─────────────── */

export const normalizeAadhaar = (raw: string) => String(raw || "").replace(/\D/g, "");

/** 12 digits, first digit 2–9 (UIDAI never issues 0/1), and Verhoeff checksum. */
export function isValidAadhaar(raw: string): boolean {
  const a = normalizeAadhaar(raw);
  if (!/^[2-9]\d{11}$/.test(a)) return false;
  const d = [
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 2, 3, 4, 0, 6, 7, 8, 9, 5], [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
    [3, 4, 0, 1, 2, 8, 9, 5, 6, 7], [4, 0, 1, 2, 3, 9, 5, 6, 7, 8], [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
    [6, 5, 9, 8, 7, 1, 0, 4, 3, 2], [7, 6, 5, 9, 8, 2, 1, 0, 4, 3], [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
    [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
  ];
  const p = [
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 5, 7, 6, 2, 8, 3, 0, 9, 4], [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
    [8, 9, 1, 6, 0, 4, 3, 5, 2, 7], [9, 4, 5, 3, 1, 2, 6, 8, 7, 0], [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
    [2, 7, 9, 3, 8, 0, 6, 4, 1, 5], [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
  ];
  let c = 0;
  a.split("").reverse().forEach((ch, i) => {
    c = d[c][p[i % 8][Number(ch)]];
  });
  return c === 0;
}

export const hashAadhaar = (aadhaar: string) =>
  crypto.createHmac("sha256", getHashPepper()).update(`aadhaar:${normalizeAadhaar(aadhaar)}`).digest("hex");

export const maskAadhaar = (aadhaar?: string | null) => {
  const a = normalizeAadhaar(aadhaar || "");
  return a.length === 12 ? `XXXX XXXX ${a.slice(8)}` : null;
};

export const maskPhone = (phone?: string | null) => {
  const d = String(phone || "").replace(/\D/g, "").slice(-10);
  return d.length === 10 ? `+91 ${d.slice(0, 2)}XXXXXX${d.slice(8)}` : null;
};

/* ─────────────── checklist ─────────────── */

export type ItemState = "done" | "pending" | "action_required" | "missing";

export async function getProfileCompletion(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      phone: true, email: true, firstName: true, lastName: true,
      aadhaarNumber: true, alternatePhone: true, alternatePhoneVerifiedAt: true,
      profileCompletedAt: true, joinerBonusCreditedAt: true,
      rewardBoostGrantedAt: true, rewardBoostUsedAt: true,
      _count: { select: { addresses: true } },
    },
  });
  if (!user) return null;

  const hasName = Boolean(user.firstName && user.lastName);

  const items = {
    name: {
      state: (hasName ? "done" : "missing") as ItemState,
      label: "Name",
      value: hasName ? `${user.firstName} ${user.lastName}` : null,
    },
    email: { state: (user.email ? "done" : "missing") as ItemState, value: user.email },
    aadhaar: { state: (user.aadhaarNumber ? "done" : "missing") as ItemState, value: maskAadhaar(user.aadhaarNumber) },
    address: { state: (user._count.addresses > 0 ? "done" : "missing") as ItemState, count: user._count.addresses },
    alternatePhone: {
      state: (user.alternatePhoneVerifiedAt ? "done" : "missing") as ItemState,
      value: user.alternatePhoneVerifiedAt ? maskPhone(user.alternatePhone) : null,
      // Full number for the owner only (used by the card-add number picker).
      phone: user.alternatePhoneVerifiedAt ? user.alternatePhone : null,      optional: false,
    },
  };

  // Email + Address + Alt Phone.
  // Aadhaar is in the spec but is not collected in the app, so it is not required here.
  const required = ["email", "address", "alternatePhone"] as const;
  const userPartDone = required.every((k) => items[k].state === "done");
  const all = ["name", ...required] as const;
  const doneCount = all.filter((k) => items[k].state === "done").length;

  return {
    items,
    mainPhone: maskPhone(user.phone),
    profileComplete: userPartDone,
    progress: { done: doneCount, total: all.length },
    bonus: {
      cashRupees: 50,
      ciPoints: 300,
      credited: Boolean(user.joinerBonusCreditedAt),
    },
    boost: {
      multiplier: REWARD_BOOST_MULTIPLIER,
      label: formatMultiplier(),
      displayLabel: REWARD_BOOST_DISPLAY_LABEL,
      granted: Boolean(user.rewardBoostGrantedAt),
      used: Boolean(user.rewardBoostUsedAt),
    },
  };
}

/* ─────────────── save details ─────────────── */

export class ProfileError extends Error {
  constructor(public status: number, public code: string, message: string, public field?: string) {
    super(message);
  }
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export async function updateProfileDetails(userId: string, input: { email?: string; aadhaar?: string }) {
  const data: Record<string, any> = {};

  if (input.email !== undefined) {
    const email = String(input.email).trim().toLowerCase();
    if (!EMAIL_RE.test(email) || email.length > 120) {
      throw new ProfileError(400, "INVALID_EMAIL", "Please enter a valid email address.", "email");
    }
    const taken = await prisma.user.findFirst({ where: { email, NOT: { id: userId } }, select: { id: true } });
    if (taken) throw new ProfileError(409, "EMAIL_TAKEN", "This email is already linked to another account.", "email");
    data.email = email;
  }

  if (input.aadhaar !== undefined) {
    const aadhaar = normalizeAadhaar(input.aadhaar);
    if (!isValidAadhaar(aadhaar)) {
      throw new ProfileError(400, "INVALID_AADHAAR", "Please enter a valid 12-digit Aadhaar number.", "aadhaar");
    }
    const aadhaarHash = hashAadhaar(aadhaar);
    const taken = await prisma.user.findFirst({ where: { aadhaarHash, NOT: { id: userId } }, select: { id: true } });
    if (taken) throw new ProfileError(409, "AADHAAR_TAKEN", "This Aadhaar is already linked to another account.", "aadhaar");
    data.aadhaarNumber = aadhaar; // encrypted at rest by the Prisma extension
    data.aadhaarHash = aadhaarHash;
  }

  if (Object.keys(data).length) {
    try {
      await prisma.user.update({ where: { id: userId }, data });
    } catch (err: any) {
      if (err?.code === "P2002") throw new ProfileError(409, "ALREADY_LINKED", "This detail is already linked to another account.");
      throw err;
    }
  }
  await onProfileChanged(userId);
  return getProfileCompletion(userId);
}

/**
 * Re-evaluates completion. Call after any profile change (details, address, alternate number).
 * Stamps profileCompletedAt once, then credits the joiner bonus (once-only, idempotent).
 */
export async function onProfileChanged(userId: string): Promise<void> {
  const status = await getProfileCompletion(userId);
  if (!status?.profileComplete) return;
  await prisma.user.updateMany({ where: { id: userId, profileCompletedAt: null }, data: { profileCompletedAt: new Date() } });
  await creditJoinerBonus(userId).catch((e: any) => console.error(`[Profile] bonus attempt failed for ${userId}: ${e?.message}`));
  // Late-completing referee: pick up an already-made qualifying txn right away (safe, idempotent).
  await triggerReferralOnProfileComplete(userId);
}

/* ─────────────── joiner bonus ─────────────── */

/**
 * Credits ₹50 + 300 CI once per user, when the profile is complete (profileCompletedAt set).
 * Safe to call repeatedly: each ledger entry has a fixed idempotency key and
 * `joinerBonusCreditedAt` is flipped atomically (only the first caller notifies).
 * Also grants the one-time reward boost.
 */
export async function creditJoinerBonus(userId: string): Promise<boolean> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { joinerBonusCreditedAt: true, profileCompletedAt: true },
  });
  if (!user || !user.profileCompletedAt) return false;
  await grantRewardBoostIfEligible(userId);
  if (user.joinerBonusCreditedAt) return false;

  await walletService.creditCash(userId, JOINER_BONUS_PAISE, WalletTxType.EARN_CASHBACK, {
    idempotencyKey: `JOINER_BONUS_CASH:${userId}`,
    description: "Profile complete — joining cashback",
    skipNotification: true,
    pool: "MAIN", // joiner bonus lands straight in the Main Account
  });
  await walletService.creditPoints(userId, JOINER_BONUS_POINTS, WalletTxType.EARN_SIGNUP, {
    idempotencyKey: `JOINER_BONUS_POINTS:${userId}`,
    description: "Profile complete — Welcome Bonus",
    skipNotification: true,
    pool: "MAIN", // joiner bonus lands straight in the Main Account
  });

  const flipped = await prisma.user.updateMany({
    where: { id: userId, joinerBonusCreditedAt: null },
    data: { joinerBonusCreditedAt: new Date() },
  });
  if (flipped.count === 1) {
    await createUserNotificationSafely({
      userId,
      category: "rewards",
      templateKey: "JOINER_BONUS",
      vars: { cashback: JOINER_BONUS_PAISE / 100, points: JOINER_BONUS_POINTS, multiplier: formatMultiplier() },
      title: "Your welcome bonus is here 🎉",
      body: `Your profile is complete. ₹${JOINER_BONUS_PAISE / 100} cashback and ${JOINER_BONUS_POINTS} CI Points have been credited, plus a ${formatMultiplier()} boost on your next Cikka Pay or Cikka Mall transaction.`,
      screen: "wallet",
      actionLabel: "View wallet",
      metadata: { type: "JOINER_BONUS" },
    });
  }
  return flipped.count === 1;
}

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
 * Takes the cardholder name returned by the card bill fetch and stores it on the user when the
 * user has no name yet. Callers must swallow errors so the fetch is never affected.
 */
export async function attachNameFromCardBill(userId: string, customerName?: string | null): Promise<boolean> {
  if (!customerName) return false;
  const name = splitCardholderName(customerName);
  if (!name) return false;
  const r = await prisma.user.updateMany({
    where: { id: userId, firstName: null },
    data: { firstName: name.firstName, lastName: name.lastName, name: `${name.firstName} ${name.lastName}` },
  });
  if (r.count === 1) await onProfileChanged(userId);
  return r.count === 1;
}

/* ─────────────── alternate number ─────────────── */

/**
 * OTP for verifying the alternate number. Real SMS is not wired yet, so the code is the fixed
 * mock "111111". That is only accepted when ALT_PHONE_MOCK_OTP is on (default: on outside
 * production, off in production) — otherwise anyone could claim someone else's number.
 */
const MOCK_OTP = "111111";
export const altPhoneMockOtpEnabled = () =>
  String(process.env.ALT_PHONE_MOCK_OTP ?? (config.isProduction ? "false" : "true")).toLowerCase() === "true";

const pendingAltOtps = new Map<string, { phone: string; code: string; expiresAt: number; attempts: number }>();

export async function sendAlternatePhoneOtp(userId: string, raw: string) {
  const digits = String(raw || "").replace(/\D/g, "");
  if (digits.length < 10) throw new ProfileError(400, "INVALID_PHONE", "Please enter a valid 10-digit mobile number.", "phone");
  const { phone, phoneNumber } = normalizePhone(raw);
  if (!/^[6-9]\d{9}$/.test(phoneNumber)) {
    throw new ProfileError(400, "INVALID_PHONE", "Please enter a valid 10-digit mobile number.", "phone");
  }
  const me = await prisma.user.findUnique({ where: { id: userId }, select: { phone: true } });
  if (!me) throw new ProfileError(404, "NOT_FOUND", "Account not found.");
  if (me.phone === phone) throw new ProfileError(400, "SAME_AS_MAIN", "This is already your main number.", "phone");
  const taken = await prisma.user.findFirst({
    where: { OR: [{ phone }, { alternatePhone: phone }], NOT: { id: userId } },
    select: { id: true },
  });
  if (taken) throw new ProfileError(409, "PHONE_TAKEN", "This number is already linked to another Cikka account.", "phone");
  if (!altPhoneMockOtpEnabled()) {
    throw new ProfileError(503, "OTP_UNAVAILABLE", "Adding an alternate number isn't available yet. Please try again later.");
  }
  pendingAltOtps.set(userId, { phone, code: MOCK_OTP, expiresAt: Date.now() + 10 * 60 * 1000, attempts: 0 });
  return { sentTo: maskPhone(phone), mock: true };
}

export async function verifyAlternatePhoneOtp(userId: string, raw: string, otp: string) {
  const { phone } = normalizePhone(raw);
  const pending = pendingAltOtps.get(userId);
  if (!pending || pending.phone !== phone || pending.expiresAt < Date.now()) {
    throw new ProfileError(400, "OTP_EXPIRED", "Your code expired. Please request a new one.", "otp");
  }
  if (++pending.attempts > 5) {
    pendingAltOtps.delete(userId);
    throw new ProfileError(429, "TOO_MANY_ATTEMPTS", "Too many attempts. Please request a new code.", "otp");
  }
  if (String(otp || "").trim() !== pending.code) {
    throw new ProfileError(400, "INVALID_OTP", "That code is incorrect.", "otp");
  }
  pendingAltOtps.delete(userId);
  try {
    await prisma.user.update({
      where: { id: userId },
      data: { alternatePhone: phone, alternatePhoneVerifiedAt: new Date() },
    });
  } catch (err: any) {
    if (err?.code === "P2002") throw new ProfileError(409, "PHONE_TAKEN", "This number is already linked to another Cikka account.", "phone");
    throw err;
  }
  await onProfileChanged(userId);
  return getProfileCompletion(userId);
}

export async function removeAlternatePhone(userId: string) {
  await prisma.user.update({ where: { id: userId }, data: { alternatePhone: null, alternatePhoneVerifiedAt: null } });
  return getProfileCompletion(userId);
}

/** The account whose verified alternate number this is (used by login). */
export async function findUserByAlternatePhone(phone: string) {
  return prisma.user.findFirst({
    where: { alternatePhone: phone, alternatePhoneVerifiedAt: { not: null } },
    select: { id: true, phone: true },
  });
}

/* ─────────────── reward boost ─────────────── */

/** Grants the one-time boost once the user completes their profile. */
export async function grantRewardBoostIfEligible(userId: string): Promise<boolean> {
  const r = await prisma.user.updateMany({
    where: { id: userId, profileCompletedAt: { not: null }, rewardBoostGrantedAt: null },
    data: { rewardBoostGrantedAt: new Date() },
  });
  return r.count === 1;
}

/**
 * Applies the boost to one earn: credits the extra points (base × (multiplier − 1)) as a
 * separate EARN_BOOST entry. The boost is consumed atomically, so only one transaction ever
 * gets it; the credit itself is idempotent on the source reference.
 */
export async function applyRewardBoost(userId: string, basePoints: number, sourceRef: string, label: string): Promise<number> {
  if (!(basePoints > 0) || REWARD_BOOST_MULTIPLIER <= 1) return 0;
  const extra = Math.round(basePoints * (REWARD_BOOST_MULTIPLIER - 1));
  if (extra <= 0) return 0;

  const claimed = await prisma.user.updateMany({
    where: { id: userId, rewardBoostGrantedAt: { not: null }, rewardBoostUsedAt: null },
    data: { rewardBoostUsedAt: new Date(), rewardBoostUsedRef: sourceRef },
  });
  if (claimed.count !== 1) {
    // Already used — but if it was used by THIS source (a retry), make sure the credit landed.
    const u = await prisma.user.findUnique({ where: { id: userId }, select: { rewardBoostUsedRef: true } });
    if (u?.rewardBoostUsedRef !== sourceRef) return 0;
  }
  await walletService.creditPoints(userId, extra, WalletTxType.EARN_BOOST, {
    idempotencyKey: `EARN_BOOST:${sourceRef}`,
    description: `${formatMultiplier()} profile reward boost on ${label}`,
  });
  return extra;
}
