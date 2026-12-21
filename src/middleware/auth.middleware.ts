import { isAccountLocked, ACCOUNT_LOCKED_MESSAGE } from "../services/accountDeletion.service";
import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import { verifySellerToken, verifyUserToken, verifyAdminToken } from "../utils/jwt";
import { AUTH_ERRORS } from "../constants/errors";
import { config } from "../config/env";
import { prisma } from "../config/prisma";

// Verifies the seller JWT on protected seller routes and attaches `req.seller = { id, teamMemberId, role }`.
export async function requireSellerAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const header = req.headers.authorization || "";
  const [scheme, token] = header.split(" ");

  if (scheme !== "Bearer" || !token) {
    res.status(401).json({ error: AUTH_ERRORS.MISSING_AUTH_HEADER });
    return;
  }

  try {
    const payload = verifySellerToken(token);
    let role = "ADMIN";

    const sellerId = typeof payload.sub === "object" && payload.sub !== null
      ? ((payload.sub as any).id || String(payload.sub))
      : (payload.sub as string);

    // Auto-heal missing Seller record to prevent foreign key constraint violations
    let suspended = false;
    try {
      const existing = await prisma.seller.findUnique({ where: { id: sellerId }, select: { id: true, isSuspended: true } });
      suspended = Boolean(existing?.isSuspended);
      if (!existing) {
        await prisma.seller.create({
          data: {
            id: sellerId,
            phone: `+9199${Date.now().toString().slice(-8)}`,
            businessName: "Merchant Partner",
            onboardingStatus: "INCOMPLETE",
          },
        });
      }
    } catch (_e) {}

    // Suspended sellers can still read their dashboard (to see why) but cannot change anything:
    // no fulfilment, product edits, withdrawals or settings.
    if (suspended && !["GET", "HEAD", "OPTIONS"].includes(req.method)) {
      res.status(403).json({ error: "Your seller account is suspended. Contact Cikka support.", code: "SELLER_SUSPENDED" });
      return;
    }

    if (payload.teamMemberId) {
      const teamMember = await prisma.teamMember.findUnique({
        where: { id: payload.teamMemberId },
      });
      if (!teamMember || teamMember.sellerId !== sellerId || teamMember.status !== "ACTIVE") {
        res.status(403).json({ error: "Access revoked or invalid team membership" });
        return;
      }
      role = teamMember.role.toUpperCase();
    }

    req.seller = { 
      id: sellerId,
      teamMemberId: payload.teamMemberId as string | undefined,
      role: role
    };
    next();
  } catch (err: any) {
    res.status(401).json({ error: err.message || AUTH_ERRORS.INVALID_SELLER_TOKEN });
  }
}

// Enforces role-based permissions on seller endpoints
export function requireRole(allowedRoles: string[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.seller) {
      res.status(401).json({ success: false, error: AUTH_ERRORS.UNAUTHORIZED });
      return;
    }
    const userRole = (req.seller.role || "ADMIN").toUpperCase();
    const normalizedAllowed = allowedRoles.map((r) => r.toUpperCase());

    const isAllowed =
      normalizedAllowed.includes(userRole) ||
      (normalizedAllowed.includes("ADMIN") && (userRole === "OWNER" || userRole === "ADMIN"));

    if (!isAllowed) {
      res.status(403).json({
        success: false,
        error: `Access denied. Only ${allowedRoles.join(", ")} role can perform this action.`,
      });
      return;
    }
    next();
  };
}

// Alias for backward compatibility with existing seller routes
export const requireAuth = requireSellerAuth;

// Verifies the user JWT on protected mobile app routes and attaches `req.user = { id }`.
export async function requireUserAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const header = req.headers.authorization || "";
  const [scheme, token] = header.split(" ");

  if (scheme !== "Bearer" || !token) {
    res.status(401).json({ error: AUTH_ERRORS.MISSING_AUTH_HEADER });
    return;
  }

  let userId: string;
  try {
    const payload = verifyUserToken(token);
    userId = payload.sub as string;
  } catch (err: any) {
    res.status(401).json({ error: err.message || AUTH_ERRORS.INVALID_USER_TOKEN });
    return;
  }

  // Accounts in their deletion grace period (or already deleted) are locked out of the API.
  if (await isAccountLocked(userId)) {
    res.status(401).json({ error: ACCOUNT_LOCKED_MESSAGE, code: "ACCOUNT_PENDING_DELETION" });
    return;
  }
  req.user = { id: userId };
  next();
}

// Alias for backward compatibility
export const requireCustomerAuth = requireUserAuth;

// Optionally verifies the user JWT if provided, attaches `req.user = { id }` if valid, proceeds regardless.
export function optionalUserAuth(req: Request, res: Response, next: NextFunction): void {
  const header = req.headers.authorization || "";
  const [scheme, token] = header.split(" ");

  if (scheme === "Bearer" && token) {
    try {
      const payload = verifyUserToken(token);
      req.user = { id: payload.sub as string };
    } catch (_err) {
      // Token invalid or expired — proceed without req.user attached
    }
  }
  next();
}

// Optionally verifies either seller JWT or user JWT if provided
export function optionalAnyAuth(req: Request, res: Response, next: NextFunction): void {
  const header = req.headers.authorization || "";
  const [scheme, token] = header.split(" ");

  if (scheme === "Bearer" && token) {
    try {
      const payload = verifySellerToken(token);
      const sellerId = typeof payload.sub === "object" && payload.sub !== null
        ? ((payload.sub as any).id || String(payload.sub))
        : (payload.sub as string);

      req.seller = { 
        id: sellerId,
        teamMemberId: payload.teamMemberId as string | undefined
      };
      next();
      return;
    } catch (_err) {
      try {
        const payload = verifyUserToken(token);
        const userId = typeof payload.sub === "object" && payload.sub !== null
          ? ((payload.sub as any).id || String(payload.sub))
          : (payload.sub as string);

        req.user = { id: userId };
        next();
        return;
      } catch (_err2) {
        try {
          const payload = verifyAdminToken(token);
          req.admin = { id: payload.id, email: payload.email, role: payload.role };
          next();
          return;
        } catch (_adminErr) {
          // Token invalid — proceed unauthenticated
        }
        // Token invalid — proceed unauthenticated
      }
    }
  }
  next();
}

// Verifies either seller JWT or user JWT for shared endpoints (e.g. KYC & Payment APIs).
export function requireAnyAuth(req: Request, res: Response, next: NextFunction): void {
  const header = req.headers.authorization || "";
  const [scheme, token] = header.split(" ");

  if (scheme !== "Bearer" || !token) {
    res.status(401).json({ success: false, error: AUTH_ERRORS.MISSING_AUTH_HEADER });
    return;
  }

  try {
    const payload = verifySellerToken(token);
    const sellerId = typeof payload.sub === "object" && payload.sub !== null
      ? ((payload.sub as any).id || String(payload.sub))
      : (payload.sub as string);

    req.seller = { 
      id: sellerId,
      teamMemberId: payload.teamMemberId as string | undefined
    };
    next();
    return;
  } catch (_err) {
    try {
      const payload = verifyUserToken(token);
      const userId = typeof payload.sub === "object" && payload.sub !== null
        ? ((payload.sub as any).id || String(payload.sub))
        : (payload.sub as string);

      req.user = { id: userId };
      next();
      return;
    } catch (_err2) {
      res.status(401).json({ success: false, error: "Invalid authentication token" });
    }
  }
}





// Verifies the admin-panel JWT (issued by /api/admin/auth/*) and attaches `req.admin`.
export async function requireAdminAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const header = req.headers.authorization || "";
  const [scheme, token] = header.split(" ");

  if (scheme !== "Bearer" || !token) {
    res.status(401).json({ error: AUTH_ERRORS.MISSING_AUTH_HEADER });
    return;
  }

  try {
    const payload = verifyAdminToken(token);
    let role = payload.role;
    // Access-code sessions (sel_admin_root / super_admin_root) have no admin row. Real admin accounts are
    // re-read on every request so a deactivated or demoted admin loses access immediately, not at token expiry.
    if (!/_root$/.test(payload.id)) {
      const row = await prisma.adminUser.findUnique({ where: { id: payload.id }, select: { role: true, isActive: true } });
      if (!row || !row.isActive) {
        res.status(401).json({ error: "Admin account is inactive" });
        return;
      }
      role = row.role;
    }
    req.admin = { id: payload.id, email: payload.email, role };
    next();
  } catch {
    res.status(401).json({ error: "Invalid or expired admin token" });
  }
}

// Admin JWT that is NOT a customer-support role. Support agents/leads/viewers receive the same token type
// as back-office admins, so routes that change money, rewards, notifications or settlements must use this.
export function requireBackOfficeAdmin(req: Request, res: Response, next: NextFunction): void {
  requireAdminAuth(req, res, () => {
    const role = String(req.admin?.role || "").toUpperCase();
    if (!role || role.startsWith("SUPPORT_")) {
      res.status(403).json({ error: "Insufficient permissions" });
      return;
    }
    next();
  });
}

// Seller-admin panel (onboarding verification, agreements, commission, product approvals): the seller-admin
// access-code token (ONBOARDING_VERIFIER) or a super admin. Never customer-support roles.
export function requireSellerAdmin(req: Request, res: Response, next: NextFunction): void {
  requireAdminAuth(req, res, () => {
    const role = String(req.admin?.role || "").toUpperCase();
    if (role !== "SUPER_ADMIN" && role !== "ONBOARDING_VERIFIER") {
      res.status(403).json({ error: "Seller admin permissions required" });
      return;
    }
    next();
  });
}

// Strict SUPER_ADMIN guard for money, commission, agreement, Hubble, and reward-config routes.
// Prevents non-support roles like ONBOARDING_VERIFIER or NOTIFICATION_ADMIN from reaching financial endpoints.
export function requireSuperAdmin(req: Request, res: Response, next: NextFunction): void {
  requireAdminAuth(req, res, () => {
    const role = String(req.admin?.role || "").toUpperCase();
    if (role !== "SUPER_ADMIN") {
      res.status(403).json({ error: "Super admin permissions required" });
      return;
    }
    next();
  });
}

// Verifies either seller JWT or admin JWT for seller operations
export function requireSellerOrAdminAuth(req: Request, res: Response, next: NextFunction): void {
  const header = req.headers.authorization || "";
  const [scheme, token] = header.split(" ");

  if (scheme !== "Bearer" || !token) {
    res.status(401).json({ error: AUTH_ERRORS.MISSING_AUTH_HEADER });
    return;
  }

  // 1. Try Seller Token
  try {
    const payload = verifySellerToken(token);
    const sellerId = typeof payload.sub === "object" && payload.sub !== null
      ? ((payload.sub as any).id || String(payload.sub))
      : (payload.sub as string);

    req.seller = {
      id: sellerId,
      teamMemberId: payload.teamMemberId as string | undefined,
      role: (payload as any).role || "ADMIN",
    };
    next();
    return;
  } catch (_sellerErr) {}

  // 2. Try Admin Token
  try {
    const payload = verifyAdminToken(token);
    req.admin = { id: payload.id, email: payload.email, role: payload.role };
    next();
    return;
  } catch (_adminErr) {}

  res.status(401).json({ error: "Invalid or expired seller or admin token" });
}

