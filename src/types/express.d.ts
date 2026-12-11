import { Request, Response, NextFunction } from "express";

// Augment the Express Request type so TypeScript knows about req.seller and req.user
// everywhere in the app without manual casting.
declare global {
  namespace Express {
    interface Request {
      seller?: { id: string, teamMemberId?: string, role?: string };
      user?: { id: string };
      admin?: { id: string, email: string, role: string };
      /** Signed-in KYC Operations Portal user */
      kycUser?: { id: string, email: string, name: string, role: "KYC_VIEWER" | "KYC_REVIEWER" | "KYC_ADMIN" };
    }
  }
}

export {};


