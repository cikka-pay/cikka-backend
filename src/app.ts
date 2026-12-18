import path from "path";
import fs from "fs";
import express from "express";
import cors from "cors";
import morgan from "morgan";
import routes from "./routes/index";
import { errorHandler } from "./middleware/error.middleware";

import { parseTrustProxy } from "./utils/trustProxy";

const app = express();
// Real client IP behind the proxy (see utils/trustProxy.ts; TRUST_PROXY env).
app.set("trust proxy", parseTrustProxy(process.env.TRUST_PROXY));

const envOrigins = (process.env.CORS_ORIGIN || "http://localhost:5173").split(",").map(o => o.trim());

app.use((_req, res, next) => {
  res.setHeader("ngrok-skip-browser-warning", "true");
  next();
});

app.use(cors({
  origin: (origin, callback) => {
    if (!origin) return callback(null, true);
    if (
      envOrigins.includes(origin) ||
      envOrigins.includes('*') ||
      origin.includes('localhost') ||
      origin.includes('127.0.0.1') ||
      origin.includes('10.') ||
      origin.includes('192.168.') ||
      origin.includes('ngrok') ||
      origin.includes('exp.direct')
    ) {
      return callback(null, true);
    }
    return callback(null, true);
  },
  credentials: true,
}));
app.use(express.json({
  limit: "50mb",
  // Keep the raw bytes for webhook signature verification (e.g. Resend inbound email)
  verify: (req, _res, buf) => {
    (req as any).rawBody = buf;
  },
}));
app.use(express.urlencoded({ limit: "50mb", extended: true }));
// Never log the query string: SSE clients pass ?token=<JWT>.
morgan.token("safe-url", (req: any) => String(req.originalUrl || req.url || "").split("?")[0]);
app.use(morgan(":method :safe-url :status :response-time ms"));

app.get("/health", (_req, res) => res.json({ status: "ok" }));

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

