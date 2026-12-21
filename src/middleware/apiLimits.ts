import type { Request } from "express";
import { createRateLimiter } from "./rateLimit.middleware";
import { normalizePhone } from "../utils/phone";

/**
 * Abuse throttles for the most expensive / most attackable routes. Per-process memory (see
 * rateLimit.middleware.ts), which is plenty to stop OTP-SMS spam and password-style guessing.
 * The dev test number 1111111111 is exempt outside production so the flow stays testable.
 */
const phoneOf = (req: Request): string | null => {
  try { return normalizePhone(String(req.body?.phone || "")).phone; } catch { return null; }
};
const isDevTestPhone = (p: string | null) =>
  !!p && process.env.NODE_ENV !== "production" && p.replace(/\D/g, "").endsWith("1111111111");

const MIN = 60_000;

/** Every /user-auth/* call, per IP (generous: many users can share one mobile-carrier IP). */
export const userAuthIpLimit = createRateLimiter({
  windowMs: 10 * MIN, max: 60,
  key: (r) => (isDevTestPhone(phoneOf(r)) ? null : `ua-ip:${r.ip}`),
});
/** Sending / re-sending an OTP SMS: costs money, so tight limits per phone and per IP. */
export const otpSendPhoneLimit = createRateLimiter({
  windowMs: 10 * MIN, max: 4,
  key: (r) => { const p = phoneOf(r); return p && !isDevTestPhone(p) ? `ua-send:${p}` : null; },
});
export const otpSendIpLimit = createRateLimiter({
  windowMs: 10 * MIN, max: 15,
  key: (r) => (isDevTestPhone(phoneOf(r)) ? null : `ua-send-ip:${r.ip}`),
});
/** Guessing the 6-digit code. */
export const otpVerifyPhoneLimit = createRateLimiter({
  windowMs: 10 * MIN, max: 8,
  key: (r) => { const p = phoneOf(r); return p && !isDevTestPhone(p) ? `ua-verify:${p}` : null; },
});

/** Money routes (/payment, /wallet): per IP, skipping provider webhooks which must never be throttled. */
const isWebhook = (r: Request) => /webhook/i.test(r.originalUrl || r.url || "");
export const paymentIpLimit = createRateLimiter({
  windowMs: MIN, max: 120,
  key: (r) => (isWebhook(r) ? null : `pay-ip:${r.ip}`),
});
export const walletIpLimit = createRateLimiter({
  windowMs: MIN, max: 120,
  key: (r) => (isWebhook(r) ? null : `wallet-ip:${r.ip}`),
});

/** Seller / admin password + OTP logins: per IP (brute force) and per identifier (targeted guessing). */
const identOf = (req: Request): string | null => {
  const b: any = req.body || {};
  const v = String(b.email || b.phone || b.phoneNumber || b.mobile || b.username || "").trim().toLowerCase();
  return v ? v.slice(0, 120) : null;
};
export const staffLoginIpLimit = createRateLimiter({
  windowMs: 10 * MIN, max: 40,
  key: (r) => (isDevTestPhone(phoneOf(r)) ? null : `staff-ip:${r.ip}`),
});
export const staffLoginIdentLimit = createRateLimiter({
  windowMs: 10 * MIN, max: 10,
  key: (r) => { const i = identOf(r); return i && !isDevTestPhone(phoneOf(r)) ? `staff-id:${i}` : null; },
});
