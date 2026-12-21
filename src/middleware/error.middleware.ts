import { Request, Response, NextFunction } from "express";
import { safeErrorSummary } from "../utils/logSafe";

interface HttpError extends Error {
  status?: number;
}

// Centralized error handler. Controllers/services should throw; this formats the response.
export function errorHandler(
  err: HttpError,
  req: Request,
  res: Response,
  _next: NextFunction
): void {
  // Never dump the raw error: upstream (axios/fetch/Prisma) errors can embed request bodies, phone numbers, tokens.
  const path = String(req.originalUrl || req.url || "").split("?")[0];
  console.error(`[error] ${req.method} ${path}`, JSON.stringify(safeErrorSummary(err)));

  const status = err.status || 500;
  const message =
    status === 500 ? "Internal server error" : err.message || "Something went wrong";

  res.status(status).json({ error: message });
}
