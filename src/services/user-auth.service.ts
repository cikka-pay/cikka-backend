import { applyReferralCode, recordSignupContext } from "./referral.service";
import { config } from "../config/env";
import { prisma } from "../config/prisma";
import { AUTH_ERRORS } from "../constants/errors";
import { otpService } from "../external";
import { issueLoginOtp, consumeLoginOtp } from "./loginOtp.store";
import { signUserToken } from "../utils/jwt";
import { normalizePhone } from "../utils/phone";
import { generateOtp } from "./auth.service";
import { findUserByAlternatePhone, maskPhone } from "./profileCompletion.service";
import { ACCOUNT_LOCKED_MESSAGE } from "./accountDeletion.service";
import { isReviewerLogin, isReviewerPhone } from "./reviewerLogin";

/**
 * If `phone` is not anyone's main number but IS a verified alternate number, returns the
 * owning account. Login with an alternate number always goes to that account, and the OTP is
 * meant for its MAIN number — so the alternate number never creates an account of its own.
 */
async function resolveAlternateLogin(phone: string): Promise<{ id: string; phone: string } | null> {
  try {
    const primary = await prisma.user.findUnique({ where: { phone }, select: { id: true, phoneVerified: true } });
    if (primary?.phoneVerified) return null;
    return await findUserByAlternatePhone(phone);
  } catch {
    return null;
  }
}


export function isDevBypassPhone(raw: string): boolean {
  // Bypass phones / auto-funded wallets exist only outside production.
  if (process.env.NODE_ENV === "production") return false;
  if (!raw) return false;
  const digits = raw.replace(/\D/g, "");
  const without91 = digits.startsWith("91") && (digits.length === 12 || digits.length === 13)
    ? digits.slice(2)
    : digits;
  return (
    without91 === "1111111111" ||
    without91 === "11111111111" ||
    digits === "1111111111" ||
    digits === "11111111111" ||
    digits.endsWith("1111111111")
  );
}

/** OTP SMS is currently switched off; this is the only code that logs in. */
export const OTP_BYPASS_CODE = "111111";

/**
 * Production login: a real random OTP is stored (hashed) in the database and sent by SMS.
 * Nothing about the code is ever returned to the client. For an alternate number the SMS goes
 * to the account's main number.
 */
async function sendProductionOtp(phone: string) {
  const altOwner = await resolveAlternateLogin(phone);
  const smsTo = altOwner ? altOwner.phone : phone;

  let isExistingUser = false;
  let isVerified = false;
  const existing = await prisma.user.findUnique({ where: { phone: smsTo } });
  isExistingUser = Boolean(existing && (existing.phoneVerified || existing.name));
  isVerified = Boolean(existing && existing.name && existing.name !== "DEV BYPASS USER");
  if (existing && (existing.deletionScheduledFor || existing.deletedAt)) {
    throw new Error(ACCOUNT_LOCKED_MESSAGE);
  }

  const code = generateOtp(6);
  await issueLoginOtp(phone, code);
  await otpService.sendSms(smsTo, code, "app_login");

  if (!altOwner) {
    await prisma.user.upsert({ where: { phone }, update: {}, create: { phone } });
  }
  return {
    isDev: false,
    isExistingUser: altOwner ? true : isExistingUser,
    isVerified,
    ...(altOwner && { viaAlternate: true, otpSentTo: maskPhone(altOwner.phone) }),
  } as any;
}

export async function sendUserOtpService(phoneRaw: string) {
  const { phone } = normalizePhone(phoneRaw);
  if (isReviewerPhone(phone)) {
    // Store-review account: no SMS is sent (the reviewers use the OTP from the review notes).
    const rev = await prisma.user.upsert({ where: { phone }, update: {}, create: { phone } });
    return { isDev: false, isExistingUser: Boolean(rev.name), isVerified: Boolean(rev.name) } as any;
  }
  if (config.isProduction) return sendProductionOtp(phone);
  const isBypassUser = isDevBypassPhone(phoneRaw) || isDevBypassPhone(phone);

  // Dev Bypass User: 1111111111 / 11111111111 (No SMS sent, MSG91 NEVER called, OTP: 111111)
  if (isBypassUser) {
    const bypassOtp = "111111";
    console.log('\n' + '='.repeat(50));
    console.log(`  📱 CIKKA DEV BYPASS USER DETECTED`);
    console.log(`  Phone : ${maskPhone(phone)}`);
    console.log(`  ZERO REQUESTS TO MSG91 (Bypass active)`);
    console.log(`  OTP Bypass Code: ${bypassOtp}`);
    console.log('='.repeat(50) + '\n');
    return {
      otp: bypassOtp,
      isDev: true,
      isExistingUser: false,
      isVerified: false,
    };
  }

  // Alternate-number login: OTP goes to the account's MAIN number; no user is created here.
  const altOwner = await resolveAlternateLogin(phone);
  if (altOwner) {
    const otp = "111111"; // mock until real SMS is wired (same as the main login below)
    console.log(`[user-auth] Alternate-number login for ${phone} -> OTP to main number ${maskPhone(altOwner.phone)}`);
    return {
      otp,
      devOtp: otp,
      isDev: true,
      isExistingUser: true,
      isVerified: false,
      viaAlternate: true,
      otpSentTo: maskPhone(altOwner.phone),
    };
  }

  // MOBILE APP DEV PHASE: Completely bypass MSG91 gateway for ANY phone number.
  // Real seller dashboard continues to use MSG91 for seller onboarding/logins.
  const bypassOtp = "111111";
  const otp = bypassOtp;

  // Check if user already exists and has a name
  let isExistingUser = false;
  let isVerified = false;
  try {
    const existing = await prisma.user.findUnique({ where: { phone } });
    isExistingUser = Boolean(existing && (existing.phoneVerified || existing.name));
    isVerified = Boolean(existing && existing.name && existing.name !== 'DEV BYPASS USER');
  } catch (_e) {
    // If DB check fails in dev/test, fallback cleanly
  }

  // Ensure user record exists via upsert
  try {
    await prisma.user.upsert({
      where: { phone },
      update: {},
      create: { phone },
    });
  } catch (err: any) {
    if (config.isProduction) throw err;
    console.warn(`[DB Warning] User upsert skipped in dev mode: ${err.message}`);
  }

  // Log clearly that MSG91 is 100% bypassed
  console.log('\n' + '='.repeat(50));
  console.log(`  📱 CIKKA MOBILE APP USER AUTH (MSG91 100% BYPASSED)`);
  console.log(`  Phone : ${maskPhone(phone)}`);
  console.log(`  OTP   : ${otp} (Zero MSG91 requests sent)`);
  console.log('='.repeat(50) + '\n');

  return {
    otp,
    devOtp: otp,
    isDev: true,
    isExistingUser,
    isVerified,
  };
}

export async function resendUserOtpService(phoneRaw: string, retryType: "text" | "voice" = "text") {
  const { phone } = normalizePhone(phoneRaw);
  if (isReviewerPhone(phone)) return { otp: undefined as string | undefined, isDev: false, message: "OTP sent successfully" };
  if (config.isProduction) {
    await sendProductionOtp(phone);
    return { otp: undefined as string | undefined, isDev: false, message: "OTP sent successfully" };
  }
  const otp = "111111";

  console.log('\n' + '='.repeat(50));
  console.log(`  📱 CIKKA MOBILE APP RESEND OTP (MSG91 100% BYPASSED)`);
  console.log(`  Phone : ${maskPhone(phone)}`);
  console.log(`  OTP   : ${otp} (Zero MSG91 requests sent)`);
  console.log('='.repeat(50) + '\n');

  return {
    otp,
    devOtp: otp,
    isDev: true,
    message: "Dev OTP: 111111 (Zero MSG91 requests sent)",
  };
}



export async function verifyUserOtpService(
  phoneRaw: string,
  otp: string,
  referralCodeRaw?: string,
  clientCtx: { deviceId?: string | null; ip?: string | null } = {}
) {
  const { phone } = normalizePhone(phoneRaw);

  // The fixed 111111 code exists only outside production. In production the code must be the real,
  // single-use OTP stored (hashed) in the database for this number.
  let isValid = !config.isProduction && otp === OTP_BYPASS_CODE;
  if (!isValid && isReviewerLogin(phone, otp)) isValid = true;
  if (!isValid) {
    isValid = await consumeLoginOtp(phone, otp);
  }

  if (!isValid) {
    throw new Error(AUTH_ERRORS.INVALID_OTP);
  }

  // Alternate-number login → sign in to the account that owns it (by its main number).
  const altOwner = isDevBypassPhone(phone) ? null : await resolveAlternateLogin(phone);
  const loginPhone = altOwner ? altOwner.phone : phone;

  // Accounts in their deletion grace period can't log in (checked outside the dev-tolerant try below).
  const lockCheck = await prisma.user.findUnique({
    where: { phone: loginPhone },
    select: { deletionScheduledFor: true, deletedAt: true },
  }).catch(() => null);
  if (lockCheck && (lockCheck.deletionScheduledFor || lockCheck.deletedAt)) {
    throw new Error(ACCOUNT_LOCKED_MESSAGE);
  }

  let isExistingUser = false;
  let isVerified = false;
  let referralApplied = false;
  // NONE | APPLIED | INVALID (no such code / own code) | NOT_ELIGIBLE (existing or already-referred user)
  let referralStatus: "NONE" | "APPLIED" | "INVALID" | "NOT_ELIGIBLE" = "NONE";
  let updatedUser = {
    id: `user_${Date.now()}`,
    phone,
    name: null as string | null,
    email: null as string | null,
    profilePic: null as string | null,
    referralCode: null as string | null,
  };

  try {
    const existing = await prisma.user.findUnique({ where: { phone: loginPhone } });
    if (existing && existing.phoneVerified) {
      isExistingUser = true;
    }

    let dbUser = await prisma.user.upsert({
      where: { phone: loginPhone },
      update: {
        phoneVerified: true,
      },
      create: {
        phone: loginPhone,
        phoneVerified: true,
        ciPoints: 0,
        cashbackBalance: 0.00,
      },
    });

    // Ensure user has a unique referralCode
    if (!dbUser.referralCode) {
      const generatedCode = `CI${dbUser.id.slice(-6).toUpperCase()}`;
      dbUser = await prisma.user.update({
        where: { id: dbUser.id },
        data: { referralCode: generatedCode },
      }).catch(() => dbUser);
    }

    // Apply referral attribution ONLY for brand-new users who have not registered/completed onboarding before
    const cleanRef = String(referralCodeRaw || '').trim().toUpperCase();
    if (cleanRef) {
      referralStatus = isExistingUser || dbUser.referredById ? "NOT_ELIGIBLE" : "INVALID"; // upgraded to APPLIED below
    }
    // Record device / IP (each only while null, so a later login that has the header completes it).
    await recordSignupContext(dbUser.id, clientCtx);
    if (!isExistingUser && !dbUser.referredById && cleanRef) {
      const res = await applyReferralCode(dbUser.id, cleanRef, clientCtx);
      if (res.status === "APPLIED") {
        referralApplied = true;
        referralStatus = "APPLIED";
      } else if (res.status === "NOT_ELIGIBLE" || res.status === "ALREADY_REFERRED" || res.status === "SUSPECTED_ABUSE") {
        referralStatus = "NOT_ELIGIBLE";
      } else {
        referralStatus = "INVALID";
      }
    }

    isVerified = Boolean(dbUser.name && dbUser.name !== 'DEV BYPASS USER');
    updatedUser = {
      id: dbUser.id,
      phone: dbUser.phone,
      name: dbUser.name,
      email: dbUser.email,
      profilePic: dbUser.profilePic,
      referralCode: dbUser.referralCode,
    };
  } catch (err: any) {
    if (config.isProduction) throw err;
    console.warn(`[DB Warning] User verify upsert skipped in dev mode: ${err.message}`);
  }

  // Claim guest orders placed with this OTP-verified phone (exact match only), once, at login.
  // The order list itself then reads by userId only.
  try {
    const last10 = String(updatedUser.phone || "").replace(/\D/g, "").slice(-10);
    if (last10.length === 10) {
      await prisma.order.updateMany({
        where: { userId: null, customerPhone: { in: [last10, `+91${last10}`, `91${last10}`, `+91 ${last10}`] } },
        data: { userId: updatedUser.id },
      });
    }
  } catch (e: any) {
    console.warn("[Auth] guest order claim skipped:", e?.message);
  }

  // Generate Mobile App User Token with role "user" and audience "cikka-mobile-app"
  const token = signUserToken(updatedUser.id);
  const onboardingStep = await getOnboardingStep(updatedUser.id).catch(() => "DONE" as OnboardingStep);

  return {
    token,
    user: { ...updatedUser, onboardingStep },
    onboardingStep,
    isExistingUser,
    isVerified,
    referralApplied,
    referralStatus,
  };
}

export type OnboardingStep = "CARD_REQUIRED" | "DONE";

/**
 * Where the user is in mandatory onboarding (drives app routing after OTP and on cold start):
 *  CARD_REQUIRED – no credit card added yet (mandatory 1 card)
 *  DONE          – card added → app home
 */
export async function getOnboardingStep(userId: string): Promise<OnboardingStep> {
  // Any card the user ever saved (any purpose, any status) completes onboarding. A revoked
  // or Mall-only card must not send a returning user back to the first-card screen.
  // Legacy rows saved before login are linked by phone only (same rule as getSavedCards).
  const owner = await prisma.user.findUnique({ where: { id: userId }, select: { phone: true } });
  const cards = await prisma.userSavedCard.count({
    where: owner?.phone ? { OR: [{ userId }, { userId: null, phone: owner.phone }] } : { userId },
  });
  return cards > 0 ? "DONE" : "CARD_REQUIRED";
}

export async function getUserProfileService(userId: string) {
  let user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      phone: true,
      name: true,
      email: true,
      phoneVerified: true,
      profilePic: true,
      ciPoints: true,
      cashbackBalance: true,
      wallet: {
        select: {
          ciPoints: true,
          cashPaise: true,
        },
      },
      createdAt: true,
    },
  });

  if (!user) {
    // Auto-heal missing user records (e.g. dev-bypass-1 or stale session token)
    const isDev = userId === "dev-bypass-1" || userId === "dev-bypass-user-id" || userId.startsWith("user_") || userId.startsWith("dev-");
    const fallbackPhone = (userId === "dev-bypass-1" || userId === "dev-bypass-user-id")
      ? "+911111111111"
      : `+91${userId.replace(/\D/g, "").padEnd(10, "0").slice(0, 10)}`;

    try {
      user = await prisma.user.upsert({
        where: { id: userId },
        update: {},
        create: {
          id: userId,
          phone: fallbackPhone,
          phoneVerified: true,
          name: isDev ? "DEV BYPASS USER" : null,
        },
        select: {
          id: true,
          phone: true,
          name: true,
          email: true,
          phoneVerified: true,
          profilePic: true,
          ciPoints: true,
          cashbackBalance: true,
          wallet: {
            select: {
              ciPoints: true,
              cashPaise: true,
            },
          },
          createdAt: true,
        },
      });
    } catch (_upsertErr) {
      user = await prisma.user.findFirst({
        where: { phone: fallbackPhone },
        select: {
          id: true,
          phone: true,
          name: true,
          email: true,
          phoneVerified: true,
          profilePic: true,
          ciPoints: true,
          cashbackBalance: true,
          wallet: {
            select: {
              ciPoints: true,
              cashPaise: true,
            },
          },
          createdAt: true,
        },
      });
    }

    if (!user) {
      throw new Error(AUTH_ERRORS.USER_NOT_FOUND);
    }
  }

  // Authoritative balance from double-entry UserWallet takes precedence
  const effectiveCiPoints = user.wallet ? user.wallet.ciPoints : 0;
  const effectiveCashback = user.wallet ? user.wallet.cashPaise / 100 : Number(user.cashbackBalance || 0);

  const onboardingStep = await getOnboardingStep(user.id).catch(() => "DONE" as OnboardingStep);
  return {
    ...user,
    onboardingStep,
    ciPoints: effectiveCiPoints,
    cashbackBalance: effectiveCashback,
  };
}

export async function updateUserProfileService(
  userId: string,
  data: { name?: string; email?: string; profilePic?: string | null }
) {
  // Check if the user exists by id
  let existing = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, phone: true },
  });

  if (!existing) {
    const isDev = userId === "dev-bypass-1" || userId === "dev-bypass-user-id" || userId.startsWith("user_") || userId.startsWith("dev-");
    const fallbackPhone = (userId === "dev-bypass-1" || userId === "dev-bypass-user-id")
      ? "+911111111111"
      : `+91${userId.replace(/\D/g, "").padEnd(10, "0").slice(0, 10)}`;

    // Try to find user by fallback phone
    existing = await prisma.user.findFirst({
      where: { phone: fallbackPhone },
      select: { id: true, phone: true },
    });

    if (!existing) {
      // Create the missing user record
      try {
        return await prisma.user.create({
          data: {
            id: userId,
            phone: fallbackPhone,
            phoneVerified: true,
            name: isDev ? (data.name || "DEV BYPASS USER") : data.name,
            ...data,
          },
          select: {
            id: true,
            phone: true,
            name: true,
            email: true,
            phoneVerified: true,
            profilePic: true,
            createdAt: true,
          },
        });
      } catch (_createErr) {
        // If creation raced or failed on phone constraint, find the user who holds that phone
        existing = await prisma.user.findFirst({
          where: { phone: fallbackPhone },
          select: { id: true, phone: true },
        });
        if (!existing) {
          throw new Error(AUTH_ERRORS.USER_NOT_FOUND);
        }
      }
    }
  }

  const user = await prisma.user.update({
    where: { id: existing.id },
    data,
    select: {
      id: true,
      phone: true,
      name: true,
      email: true,
      phoneVerified: true,
      profilePic: true,
      createdAt: true,
    },
  });

  return user;
}