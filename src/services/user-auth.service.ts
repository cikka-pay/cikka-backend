import { config } from "../config/env";
import { isReferralCodeEligible } from "./referral.service";
import { prisma } from "../config/prisma";
import { AUTH_ERRORS } from "../constants/errors";
import { otpService } from "../external";
import { signUserToken } from "../utils/jwt";
import { normalizePhone } from "../utils/phone";
import { generateOtp, isOtpValid } from "./auth.service";
import { findUserByAlternatePhone, maskPhone } from "./profileCompletion.service";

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

// In-memory OTP store for transient verification (production uses Redis/Cache)
const pendingOtps = new Map<string, { code: string; expiresAt: Date }>();

export function isDevBypassPhone(raw: string): boolean {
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

export async function sendUserOtpService(phoneRaw: string) {
  const { phone } = normalizePhone(phoneRaw);
  const isBypassUser = isDevBypassPhone(phoneRaw) || isDevBypassPhone(phone);
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

  // Dev Bypass User: 1111111111 / 11111111111 (No SMS sent, MSG91 NEVER called, OTP: 111111, PAN: AAAAA1111A)
  if (isBypassUser) {
    const bypassOtp = "111111";
    pendingOtps.set(phone, { code: bypassOtp, expiresAt });
    console.log('\n' + '='.repeat(50));
    console.log(`  📱 CIKKA DEV BYPASS USER DETECTED (${phoneRaw})`);
    console.log(`  Phone : ${maskPhone(phone)}`);
    console.log(`  ZERO REQUESTS TO MSG91 (Bypass active)`);
    console.log(`  OTP Bypass Code: ${bypassOtp}`);
    console.log(`  PAN Bypass Code: AAAAA1111A`);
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
    pendingOtps.set(phone, { code: otp, expiresAt });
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

  // Prune expired OTP entries
  const now = new Date();
  for (const [key, value] of pendingOtps.entries()) {
    if (value.expiresAt < now) {
      pendingOtps.delete(key);
    }
  }

  // Store OTP in transient cache store
  pendingOtps.set(phone, { code: otp, expiresAt });

  // Check if user already exists and has completed PAN onboarding (has name and verified)
  let isExistingUser = false;
  let isVerified = false;
  try {
    const existing = await prisma.user.findUnique({ where: { phone } });
    isExistingUser = Boolean(existing && (existing.phoneVerified || existing.name));
    isVerified = Boolean(existing && existing.panVerified && existing.name && existing.name !== 'DEV BYPASS USER');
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
  const otp = "111111";
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
  pendingOtps.set(phone, { code: otp, expiresAt });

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
  referralCodeRaw?: string
) {
  const { phone } = normalizePhone(phoneRaw);
  const pending = pendingOtps.get(phone);

  // OTP SMS is switched off for now: the ONLY accepted bypass code is 111111.
  // A real pending OTP (once SMS is switched back on) is still honoured.
  let isValid = otp === OTP_BYPASS_CODE;
  if (!isValid && pending && isOtpValid(pending.code, otp, pending.expiresAt)) {
    isValid = true;
  }

  if (!isValid) {
    throw new Error(AUTH_ERRORS.INVALID_OTP);
  }

  // Clear OTP state
  pendingOtps.delete(phone);

  // Alternate-number login → sign in to the account that owns it (by its main number).
  const altOwner = isDevBypassPhone(phone) ? null : await resolveAlternateLogin(phone);
  const loginPhone = altOwner ? altOwner.phone : phone;

  let alreadyRegistered = false;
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
    panVerified: false,
    panNumber: null as string | null,
    profilePic: null as string | null,
    referralCode: null as string | null,
  };

  try {
    const existing = await prisma.user.findUnique({ where: { phone: loginPhone } });
    // A number that was ever registered (verified, or already has a name) can never be referred.
    alreadyRegistered = Boolean(existing && (existing.phoneVerified || existing.name));
    if (existing && existing.phoneVerified) {
      isExistingUser = true;
    }

    const isBypass = isDevBypassPhone(phone);
    let dbUser = await prisma.user.upsert({
      where: { phone: loginPhone },
      update: {
        phoneVerified: true,
        ...(isBypass ? { ciPoints: 100000, cashbackBalance: 10000.00 } : {}),
      },
      create: {
        phone: loginPhone,
        phoneVerified: true,
        ciPoints: isBypass ? 100000 : 0,
        cashbackBalance: isBypass ? 10000.00 : 0.00,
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

    // Referral: only a BRAND-NEW mobile number can be referred. A number that is already registered
    // gets no referral — even if that account hasn't updated its profile, paid or ordered yet.
    const cleanRef = String(referralCodeRaw || '').trim().toUpperCase();
    if (cleanRef) {
      const eligible = !alreadyRegistered && !dbUser.referredById && (await isReferralCodeEligible(dbUser.id));
      referralStatus = eligible ? "INVALID" : "NOT_ELIGIBLE"; // INVALID until a real referrer is found below
      if (eligible && cleanRef !== dbUser.referralCode) {
        const referrer = await prisma.user.findFirst({
          where: {
            OR: [
              { referralCode: cleanRef },
              ...(cleanRef.startsWith('CI') && cleanRef.length >= 6
                ? [{ id: { endsWith: cleanRef.slice(2).toLowerCase() } }]
                : []),
            ],
          },
          select: { id: true },
        });

        if (referrer && referrer.id !== dbUser.id) {
          dbUser = await prisma.user.update({
            where: { id: dbUser.id },
            data: { referredById: referrer.id },
          });
          referralApplied = true;
          referralStatus = "APPLIED";
        }
      }
    }

    if (isBypass) {
      await prisma.userWallet.upsert({
        where: { userId: dbUser.id },
        update: {
          ciPoints: 100000,
          cashPaise: 1000000, // ₹10,000 in paise
          lifetimeEarnedPoints: 100000,
          lifetimeEarnedPaise: 1000000,
        },
        create: {
          userId: dbUser.id,
          ciPoints: 100000,
          cashPaise: 1000000, // ₹10,000 in paise
          lifetimeEarnedPoints: 100000,
          lifetimeEarnedPaise: 1000000,
        },
      }).catch((e) => console.warn('[user-auth] Bypass wallet seeding error:', e.message));
    }

    isVerified = Boolean(dbUser.panVerified && dbUser.name && dbUser.name !== 'DEV BYPASS USER');
    updatedUser = {
      id: dbUser.id,
      phone: dbUser.phone,
      name: dbUser.name,
      email: dbUser.email,
      panVerified: dbUser.panVerified,
      panNumber: dbUser.panNumber,
      profilePic: dbUser.profilePic,
      referralCode: dbUser.referralCode,
    };
  } catch (err: any) {
    if (config.isProduction) throw err;
    console.warn(`[DB Warning] User verify upsert skipped in dev mode: ${err.message}`);
  }

  // Generate Mobile App User Token with role "user" and audience "cikka-mobile-app"
  const token = signUserToken(updatedUser.id);
  const onboardingStep = await getOnboardingStep(updatedUser.id).catch(() => "PAN_REQUIRED" as OnboardingStep);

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

export type OnboardingStep = "PAN_REQUIRED" | "CARD_REQUIRED" | "DONE";

/**
 * Where the user is in mandatory onboarding (drives app routing after OTP and on cold start):
 *  PAN_REQUIRED  – PAN + DOB not saved yet
 *  CARD_REQUIRED – PAN saved, no credit card added yet (mandatory 1 card)
 *  DONE          – both done → app home
 */
export async function getOnboardingStep(userId: string): Promise<OnboardingStep> {
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { panHash: true, dateOfBirth: true } });
  if (!u?.panHash || !u.dateOfBirth) return "PAN_REQUIRED";
  const cards = await prisma.userSavedCard.count({ where: { userId } });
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
      panVerified: true,
      panNumber: true,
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
          panVerified: true,
          panNumber: true,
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
          panVerified: true,
          panNumber: true,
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
  const isBypass = isDevBypassPhone(user.phone) || user.id === "dev-bypass-1" || user.id === "dev-bypass-user-id";
  if (isBypass) {
    if (!user.wallet || user.wallet.ciPoints < 100000 || user.wallet.cashPaise < 1000000) {
      await prisma.userWallet.upsert({
        where: { userId: user.id },
        update: {
          ciPoints: Math.max(user.wallet?.ciPoints ?? 0, 100000),
          cashPaise: Math.max(user.wallet?.cashPaise ?? 0, 1000000),
          lifetimeEarnedPoints: Math.max(user.wallet?.ciPoints ?? 0, 100000),
          lifetimeEarnedPaise: Math.max(user.wallet?.cashPaise ?? 0, 1000000),
        },
        create: {
          userId: user.id,
          ciPoints: 100000,
          cashPaise: 1000000,
          lifetimeEarnedPoints: 100000,
          lifetimeEarnedPaise: 1000000,
        },
      }).catch(() => {});
    }
  }

  const effectiveCiPoints = isBypass
    ? Math.max(user.wallet?.ciPoints ?? 0, 100000)
    : (user.wallet ? user.wallet.ciPoints : 0);
  const effectiveCashback = isBypass
    ? Math.max(user.wallet ? user.wallet.cashPaise / 100 : 0, 10000)
    : (user.wallet ? user.wallet.cashPaise / 100 : Number(user.cashbackBalance || 0));

  const onboardingStep = await getOnboardingStep(user.id).catch(() => "PAN_REQUIRED" as OnboardingStep);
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
            panVerified: true,
            panNumber: true,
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
      panVerified: true,
      panNumber: true,
      profilePic: true,
      createdAt: true,
    },
  });

  return user;
}