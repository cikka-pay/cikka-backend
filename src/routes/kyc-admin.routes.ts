/**
 * KYC Operations Portal API — /api/kyc-admin
 * Auth: httpOnly cookie session (password + TOTP). CSRF: X-KYC-Portal header + Origin allowlist.
 */
import { NextFunction, Request, Response, Router } from "express";
import multer from "multer";
import * as kyc from "../controllers/kyc-admin.controller";
import { portalCsrfGuard, requireKycRole } from "../kyc/portalAuth";

const router = Router();

// Never cache portal responses (PII).
router.use((_req: Request, res: Response, next: NextFunction) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  next();
});
router.use(portalCsrfGuard);

/* Simple in-memory rate limit for the unauthenticated auth endpoints (per IP). */
const hits = new Map<string, number[]>();
function authRateLimit(max: number, windowMs: number) {
  return (req: Request, res: Response, next: NextFunction) => {
    const key = `${req.path}:${req.ip}`;
    const now = Date.now();
    const list = (hits.get(key) || []).filter((t) => now - t < windowMs);
    if (list.length >= max) {
      res.status(429).json({ error: "Too many requests. Please wait a minute and try again." });
      return;
    }
    list.push(now);
    hits.set(key, list);
    next();
  };
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const okName = /\.csv$/i.test(file.originalname);
    const okType = ["text/csv", "application/vnd.ms-excel", "text/plain", "application/csv", "application/octet-stream"].includes(file.mimetype);
    cb(null, okName && okType);
  },
});

// Auth
router.post("/auth/login", authRateLimit(10, 60_000), kyc.login);
router.post("/auth/totp", authRateLimit(10, 60_000), kyc.verifyTotpStep);
router.post("/auth/refresh", authRateLimit(30, 60_000), kyc.refresh);
router.post("/auth/logout", kyc.logout);
router.get("/auth/me", requireKycRole("KYC_VIEWER"), kyc.me);

// Dashboard + batches
router.get("/stats", requireKycRole("KYC_VIEWER"), kyc.stats);
router.get("/batches", requireKycRole("KYC_VIEWER"), kyc.listBatches);
router.get("/batches/:id", requireKycRole("KYC_VIEWER"), kyc.getBatch);
router.get("/batches/:id/export.csv", requireKycRole("KYC_REVIEWER"), kyc.exportBatchCsv);

// Submissions
router.get("/submissions", requireKycRole("KYC_VIEWER"), kyc.listSubmissions);
router.post("/submissions/bulk-review", requireKycRole("KYC_REVIEWER"), kyc.bulkReview);
router.get("/submissions/:id", requireKycRole("KYC_VIEWER"), kyc.getSubmission);
router.post("/submissions/:id/reveal", requireKycRole("KYC_REVIEWER"), kyc.revealPan);
router.patch("/submissions/:id", requireKycRole("KYC_REVIEWER"), kyc.updateSubmission);
router.post("/submissions/:id/override", requireKycRole("KYC_ADMIN"), kyc.overrideSubmission);

// TRACES
router.post("/traces/upload", requireKycRole("KYC_REVIEWER"), (req, res, next) => {
  upload.single("file")(req, res, (err: any) => {
    if (err) {
      res.status(400).json({ error: err.code === "LIMIT_FILE_SIZE" ? "File is larger than 5 MB." : "Upload failed." });
      return;
    }
    next();
  });
}, kyc.uploadTraces);
router.get("/traces/uploads", requireKycRole("KYC_VIEWER"), kyc.listUploads);

// Exports, audit, team
router.get("/exports", requireKycRole("KYC_VIEWER"), kyc.listExports);
router.get("/audit", requireKycRole("KYC_REVIEWER"), kyc.listAudit);
router.get("/team", requireKycRole("KYC_ADMIN"), kyc.listTeam);
router.post("/team", requireKycRole("KYC_ADMIN"), kyc.createTeamMember);
router.patch("/team/:id", requireKycRole("KYC_ADMIN"), kyc.updateTeamMember);
router.post("/team/:id/reset", requireKycRole("KYC_ADMIN"), kyc.resetTeamMember);

export default router;
