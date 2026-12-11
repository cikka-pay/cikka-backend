/// <reference path="../types/express.d.ts" />
/**
 * KYC Operations Portal authentication.
 *
 * - Password (bcrypt) → short-lived challenge token → TOTP code (mandatory for every user).
 * - Access token: 15-min JWT signed with KYC_PORTAL_JWT_SECRET (separate from app/seller/admin secrets),
 *   audience "cikka-kyc-portal", in an httpOnly SameSite=Strict cookie.
 * - Refresh token: random 256-bit, only its SHA-256 stored (KycPortalSession), rotated on every use,
 *   reuse of a revoked token revokes all of that user's sessions.
 * - Lockout: 5 failed password/TOTP attempts → 15-min lock.
 * - CSRF: SameSite=Strict cookies + required `X-KYC-Portal: 1` header + Origin allowlist on writes.
 */
import crypto from "crypto";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { NextFunction, Request, Response } from "express";
import { prisma } from "../config/prisma";

export type KycRole = "KYC_VIEWER" | "KYC_REVIEWER" | "KYC_ADMIN";
export const KYC_ROLES: KycRole[] = ["KYC_VIEWER", "KYC_REVIEWER", "KYC_ADMIN"];
const ROLE_RANK: Record<KycRole, number> = { KYC_VIEWER: 1, KYC_REVIEWER: 2, KYC_ADMIN: 3 };

export const ACCESS_COOKIE = "kyc_at";
export const REFRESH_COOKIE = "kyc_rt";
const ACCESS_TTL_S = 15 * 60;
const REFRESH_TTL_MS = 12 * 60 * 60 * 1000; // 12 h max session
const CHALLENGE_TTL_S = 5 * 60;
const AUDIENCE = "cikka-kyc-portal";
export const MAX_FAILED_ATTEMPTS = 5;
export const LOCK_MS = 15 * 60 * 1000;

const isProd = () => process.env.NODE_ENV === "production";

export function getPortalSecret(): string {
  const s = (process.env.KYC_PORTAL_JWT_SECRET || "").trim();
  if (s.length >= 32) return s;
  if (isProd()) throw new Error("KYC_PORTAL_JWT_SECRET (32+ chars) must be set in production.");
  return "cikka-kyc-portal-dev-secret-change-me-0123456789";
}

export function allowedPortalOrigins(): string[] {
  const env = (process.env.KYC_PORTAL_ORIGINS || "")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  if (env.length) return env;
  return isProd() ? [] : ["http://localhost:5174", "http://127.0.0.1:5174"];
}

/* ─────────────── passwords ─────────────── */

export const hashPassword = (pw: string) => bcrypt.hash(pw, 12);
export const checkPassword = (pw: string, hash: string) => bcrypt.compare(pw, hash).catch(() => false);

/** 16-char temporary password with upper/lower/digit/symbol. */
export function generateTempPassword(): string {
  const sets = ["ABCDEFGHJKLMNPQRSTUVWXYZ", "abcdefghijkmnopqrstuvwxyz", "23456789", "!@#$%^&*-_"];
  const all = sets.join("");
  const chars = sets.map((s) => s[crypto.randomInt(s.length)]);
  while (chars.length < 16) chars.push(all[crypto.randomInt(all.length)]);
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join("");
}

export function passwordPolicyError(pw: string): string | null {
  if (typeof pw !== "string" || pw.length < 12) return "Password must be at least 12 characters.";
  if (!/[A-Z]/.test(pw) || !/[a-z]/.test(pw) || !/\d/.test(pw)) return "Password needs upper, lower case and a number.";
  return null;
}

/* ─────────────── tokens ─────────────── */

export function signChallenge(userId: string): string {
  return jwt.sign({ sub: userId, typ: "challenge" }, getPortalSecret(), { audience: AUDIENCE, expiresIn: CHALLENGE_TTL_S });
}

export function verifyChallenge(token: string): string | null {
  try {
    const p = jwt.verify(token, getPortalSecret(), { audience: AUDIENCE }) as any;
    return p?.typ === "challenge" && typeof p.sub === "string" ? p.sub : null;
  } catch {
    return null;
  }
}

function signAccess(user: { id: string; role: string }, sessionId: string): string {
  return jwt.sign({ sub: user.id, role: user.role, sid: sessionId, typ: "access" }, getPortalSecret(), {
    audience: AUDIENCE,
    expiresIn: ACCESS_TTL_S,
  });
}

const sha256 = (v: string) => crypto.createHash("sha256").update(v).digest("hex");

function cookieOptions(maxAgeMs: number, path = "/") {
  return {
    httpOnly: true,
    secure: isProd(),
    sameSite: "strict" as const,
    path,
    maxAge: maxAgeMs,
  };
}

export function readCookie(req: Request, name: string): string | null {
  const header = req.headers.cookie || "";
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return null;
}

export const clientIp = (req: Request) =>
  String((req.headers["x-forwarded-for"] as string | undefined)?.split(",")[0] || req.ip || "").trim() || null;

/** Creates a session and sets both cookies. */
export async function startSession(req: Request, res: Response, user: { id: string; role: string }) {
  const refresh = crypto.randomBytes(32).toString("base64url");
  const session = await prisma.kycPortalSession.create({
    data: {
      userId: user.id,
      tokenHash: sha256(refresh),
      expiresAt: new Date(Date.now() + REFRESH_TTL_MS),
      ip: clientIp(req),
      userAgent: String(req.headers["user-agent"] || "").slice(0, 300),
    },
  });
  res.cookie(ACCESS_COOKIE, signAccess(user, session.id), cookieOptions(ACCESS_TTL_S * 1000));
  res.cookie(REFRESH_COOKIE, refresh, cookieOptions(REFRESH_TTL_MS, "/api/kyc-admin/auth"));
}

/** Rotates the refresh token. Returns the user or null (and clears cookies) when invalid. */
export async function rotateSession(req: Request, res: Response) {
  const token = readCookie(req, REFRESH_COOKIE);
  if (!token) return null;
  const session = await prisma.kycPortalSession.findUnique({ where: { tokenHash: sha256(token) }, include: { user: true } });
  if (!session) return null;
  if (session.revokedAt) {
    // Reuse of a rotated/revoked token → assume theft, kill every session of this user.
    await prisma.kycPortalSession.updateMany({ where: { userId: session.userId, revokedAt: null }, data: { revokedAt: new Date() } });
    return null;
  }
  if (session.expiresAt < new Date() || !session.user.isActive) return null;

  await prisma.kycPortalSession.update({ where: { id: session.id }, data: { revokedAt: new Date() } });
  await startSession(req, res, session.user);
  return session.user;
}

export async function endSession(req: Request, res: Response) {
  const token = readCookie(req, REFRESH_COOKIE);
  if (token) {
    await prisma.kycPortalSession.updateMany({ where: { tokenHash: sha256(token), revokedAt: null }, data: { revokedAt: new Date() } });
  }
  clearCookies(res);
}

export function clearCookies(res: Response) {
  res.clearCookie(ACCESS_COOKIE, { path: "/" });
  res.clearCookie(REFRESH_COOKIE, { path: "/api/kyc-admin/auth" });
}

/* ─────────────── middleware ─────────────── */

/** CSRF: every portal request must carry the custom header; writes must also come from an allowed Origin. */
export function portalCsrfGuard(req: Request, res: Response, next: NextFunction) {
  if (req.headers["x-kyc-portal"] !== "1") {
    res.status(403).json({ error: "Missing portal header", code: "CSRF" });
    return;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    const origin = String(req.headers.origin || "").replace(/\/+$/, "");
    // Same-origin requests through the dev proxy / same host may omit Origin; cross-site browsers always send it.
    if (origin && !allowedPortalOrigins().includes(origin)) {
      res.status(403).json({ error: "Origin not allowed", code: "CSRF" });
      return;
    }
  }
  next();
}

/** Requires a valid access cookie (and an active, un-revoked session) with at least `minRole`. */
export function requireKycRole(minRole: KycRole = "KYC_VIEWER") {
  return async (req: Request, res: Response, next: NextFunction) => {
    const token = readCookie(req, ACCESS_COOKIE);
    if (!token) {
      res.status(401).json({ error: "Not signed in", code: "UNAUTHENTICATED" });
      return;
    }
    let payload: any;
    try {
      payload = jwt.verify(token, getPortalSecret(), { audience: AUDIENCE });
    } catch {
      res.status(401).json({ error: "Session expired", code: "UNAUTHENTICATED" });
      return;
    }
    if (payload?.typ !== "access") {
      res.status(401).json({ error: "Invalid session", code: "UNAUTHENTICATED" });
      return;
    }
    const [user, session] = await Promise.all([
      prisma.kycPortalUser.findUnique({ where: { id: String(payload.sub) } }),
      prisma.kycPortalSession.findUnique({ where: { id: String(payload.sid) } }),
    ]);
    // Each access token is bound to one session; rotation/logout revokes it, so old access tokens die immediately.
    if (
      !user ||
      !user.isActive ||
      !session ||
      session.revokedAt ||
      session.userId !== user.id ||
      session.expiresAt < new Date()
    ) {
      res.status(401).json({ error: "Session ended", code: "UNAUTHENTICATED" });
      return;
    }
    const role = (KYC_ROLES.includes(user.role as KycRole) ? user.role : "KYC_VIEWER") as KycRole;
    if (ROLE_RANK[role] < ROLE_RANK[minRole]) {
      res.status(403).json({ error: "You don't have permission for this action", code: "FORBIDDEN" });
      return;
    }
    req.kycUser = { id: user.id, email: user.email, name: user.name, role };
    next();
  };
}

export const publicUser = (u: {
  id: string;
  email: string;
  name: string;
  role: string;
  isActive?: boolean;
  lastLoginAt?: Date | null;
  totpEnabled?: boolean;
}) => ({
  id: u.id,
  email: u.email,
  name: u.name,
  role: u.role,
  isActive: u.isActive,
  lastLoginAt: u.lastLoginAt ? u.lastLoginAt.toISOString() : null,
  totpEnabled: u.totpEnabled,
});
