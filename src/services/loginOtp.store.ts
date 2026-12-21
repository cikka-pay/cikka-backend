/**
 * Login OTP store (database). Replaces the in-memory Map, so a code survives a restart and works
 * with several instances behind a load balancer. Only an HMAC hash of the code is stored.
 */
import crypto from "crypto";
import { prisma } from "../config/prisma";
import { config } from "../config/env";

const OTP_TTL_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5;
/** Minimum gap between two SMS for the same number (stops resend-button spam). */
export const OTP_RESEND_COOLDOWN_MS = 30 * 1000;

function secret(): string {
  const s = process.env.JWT_USER_SECRET || process.env.JWT_CUSTOMER_SECRET || process.env.JWT_SECRET || config.jwtUserSecret;
  if (!s) throw new Error("JWT secret is not set");
  return s;
}
function hashCode(phone: string, code: string): string {
  return crypto.createHmac("sha256", secret()).update(`login-otp:${phone}:${code}`).digest("hex");
}

/** Stores a new code for the phone. Throws a user-facing error when asked again too quickly. */
export async function issueLoginOtp(phone: string, code: string): Promise<void> {
  const last = await prisma.loginOtp.findFirst({ where: { phone }, orderBy: { createdAt: "desc" }, select: { createdAt: true } });
  if (last && Date.now() - last.createdAt.getTime() < OTP_RESEND_COOLDOWN_MS) {
    throw new Error("Please wait a few seconds before requesting another OTP.");
  }
  await prisma.loginOtp.create({
    data: { phone, codeHash: hashCode(phone, code), expiresAt: new Date(Date.now() + OTP_TTL_MS) },
  });
  // Housekeeping: drop this phone's expired / used codes.
  await prisma.loginOtp
    .deleteMany({ where: { phone, OR: [{ expiresAt: { lt: new Date() } }, { usedAt: { not: null } }] } })
    .catch(() => {});
}

/** True (and the code is consumed) only for the newest unexpired code with attempts left. */
export async function consumeLoginOtp(phone: string, code: string): Promise<boolean> {
  const rec = await prisma.loginOtp.findFirst({
    where: { phone, usedAt: null, expiresAt: { gt: new Date() } },
    orderBy: { createdAt: "desc" },
  });
  if (!rec || rec.attempts >= MAX_ATTEMPTS) return false;
  const a = Buffer.from(rec.codeHash, "hex");
  const b = Buffer.from(hashCode(phone, String(code).trim()), "hex");
  const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
  if (!ok) {
    await prisma.loginOtp.update({ where: { id: rec.id }, data: { attempts: { increment: 1 } } });
    return false;
  }
  // Single use: only one concurrent request can flip usedAt.
  const res = await prisma.loginOtp.updateMany({ where: { id: rec.id, usedAt: null }, data: { usedAt: new Date() } });
  return res.count === 1;
}
