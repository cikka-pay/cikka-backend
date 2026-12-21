import path from "path";
import fs from "fs";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import morgan from "morgan";
import routes from "./routes/index";
import { errorHandler } from "./middleware/error.middleware";

import { parseTrustProxy } from "./utils/trustProxy";
import { prisma } from "./config/prisma";
import { config } from "./config/env";
import { redactPii } from "./utils/logSafe";

const app = express();
// Real client IP behind the proxy (see utils/trustProxy.ts; TRUST_PROXY env).
app.set("trust proxy", parseTrustProxy(process.env.TRUST_PROXY));
// Standard security headers. This is a JSON API (no HTML served), so CSP is off; uploads are served cross-origin to the apps/sites.
app.use(helmet({ contentSecurityPolicy: false, crossOriginResourcePolicy: { policy: "cross-origin" } }));

const envOrigins = (process.env.CORS_ORIGIN || "http://localhost:5173").split(",").map(o => o.trim());

app.use((_req, res, next) => {
  res.setHeader("ngrok-skip-browser-warning", "true");
  next();
});

// Browsers only. The mobile app (and server-to-server webhooks) send no Origin header, so CORS never
// applies to them and they are never blocked here.
// Production: only CORS_ORIGIN (comma separated) + the Cikka sites below may call the API from a browser.
// Anything else gets no CORS headers (the browser blocks the response). Non-production stays permissive
// so local dev, ngrok and Expo tunnels keep working.
const BUILTIN_PROD_ORIGINS = [
  "https://cikka.club",
  "https://www.cikka.club",
  "https://seller.cikka.club",
];
const prodAllowedOrigins = new Set(
  [...envOrigins, ...BUILTIN_PROD_ORIGINS, config.sellerPortalUrl].filter((o) => o && o !== "*")
);
const warnedOrigins = new Set<string>();

app.use(cors({
  origin: (origin, callback) => {
    if (!origin) return callback(null, true);
    if (!config.isProduction) return callback(null, true);
    if (prodAllowedOrigins.has(origin)) return callback(null, true);
    if (!warnedOrigins.has(origin)) {
      warnedOrigins.add(origin);
      console.warn(`[cors] blocked browser origin ${origin} (add it to CORS_ORIGIN if it is yours)`);
    }
    return callback(null, false);
  },
  credentials: true,
}));
// Keep the raw bytes for webhook signature verification (e.g. Resend inbound email, Razorpay, WhatsApp).
const keepRawBody = (req: any, _res: any, buf: Buffer) => {
  req.rawBody = buf;
};
const jsonParser = (limit: string) => express.json({ limit, verify: keepRawBody });

// Body size limits. Default is small so a single request can't exhaust memory; the few routes that
// legitimately need more get their own parser FIRST (body-parser skips a body that is already parsed).
//  - seller CSV bulk import: CSV is capped at 2 MB in productBulkImport.service, plus JSON overhead
//  - Resend inbound-email webhook: full email payloads
// File uploads use multer (upload.middleware) and are not affected by these limits.
const BULK_IMPORT_PATHS = ["/api/products/bulk", "/api/v1/products/bulk"];
const INBOUND_EMAIL_PATHS = ["/api/support/inbound-email", "/api/v1/support/inbound-email"];
app.use(BULK_IMPORT_PATHS, jsonParser("4mb"));
app.use(INBOUND_EMAIL_PATHS, jsonParser("10mb"));
app.use(jsonParser("1mb"));
app.use(express.urlencoded({ limit: "100kb", extended: true }));
// Never log the query string: SSE clients pass ?token=<JWT>.
morgan.token("safe-url", (req: any) => String(req.originalUrl || req.url || "").split("?")[0]);
app.use(morgan(":method :safe-url :status :response-time ms"));

// Liveness: the process is up. Used by the Docker HEALTHCHECK (a database blip must not restart the container).
app.get("/health/live", (_req, res) => res.json({ status: "ok" }));

// Readiness: the process AND its database are reachable. Point the load balancer / Railway healthcheck here
// so traffic isn't routed to an instance that can't serve requests. Error details are never returned.
app.get("/health", async (_req, res) => {
  try {
    await Promise.race([
      prisma.$queryRaw`SELECT 1`,
      new Promise((_, reject) => setTimeout(() => reject(new Error("db health check timeout")), 3000)),
    ]);
    res.json({ status: "ok", db: "up" });
  } catch (err: any) {
    console.error("[health] database check failed:", redactPii(err?.message));
    res.status(503).json({ status: "unavailable", db: "down" });
  }
});

// Serve uploaded files statically
const tmpUploadsDir = path.resolve("/tmp", "uploads");
if (!fs.existsSync(tmpUploadsDir)) {
  try {
    fs.mkdirSync(tmpUploadsDir, { recursive: true });
  } catch {}
}
// Only public image folders are served; every response is locked down so an uploaded
// file can never execute as HTML/script on the API origin.
const PUBLIC_UPLOAD_FOLDERS = new Set(["images", "products", "logos", "avatars"]);
app.use("/uploads", (req, res, next) => {
  const first = req.path.replace(/^\/+/, "").split("/")[0];
  if (!PUBLIC_UPLOAD_FOLDERS.has(first) || /\.svg$/i.test(req.path)) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
  next();
});
app.use("/uploads", express.static(tmpUploadsDir, { dotfiles: "deny", index: false }));
app.use("/uploads", express.static(path.resolve(process.cwd(), "uploads"), { dotfiles: "deny", index: false }));

// API v1 routes
app.use("/api", routes);
app.use("/api/v1", routes);


app.use((_req, res) => {
  res.status(404).json({ error: "Not found" });
});

app.use(errorHandler);

export default app;

