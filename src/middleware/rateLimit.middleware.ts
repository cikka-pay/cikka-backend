import type { Request, Response, NextFunction } from "express";

/**
 * Small in-memory fixed-window limiter (express-rate-limit is not a dependency). State is per
 * process: with N instances the effective limit is up to N x max. Fine for abuse throttling.
 */
export function createRateLimiter(opts: { windowMs: number; max: number; key: (req: Request) => string | null; body?: unknown }) {
  const hits = new Map<string, { n: number; resetAt: number }>();
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
  }, Math.min(opts.windowMs, 60_000));
  timer.unref?.();
  const limiter = (req: Request, res: Response, next: NextFunction) => {
    const k = opts.key(req);
    if (!k) return next();
    const now = Date.now();
    const cur = hits.get(k);
    if (!cur || cur.resetAt <= now) { hits.set(k, { n: 1, resetAt: now + opts.windowMs }); return next(); }
    cur.n += 1;
    if (cur.n > opts.max) {
      res.setHeader("Retry-After", String(Math.ceil((cur.resetAt - now) / 1000)));
      res.status(429).json(opts.body ?? { success: false, error: "Too many requests. Please try again later." });
      return;
    }
    next();
  };
  (limiter as any).reset = () => hits.clear();
  return limiter as typeof limiter & { reset: () => void };
}
