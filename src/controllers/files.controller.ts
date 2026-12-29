import { Request, Response } from "express";
import { asyncHandler } from "../utils/asyncHandler";
import { storageService } from "../external";
import { isSafeKey } from "../external/storage/storage.utils";
import { uploadFile } from "../services/upload.service";
import { sniffImageMime } from "../utils/imageSniff";

// Folders a client may upload into via POST /uploads/image.
const IMAGE_FOLDERS = ["images", "products", "logos", "avatars", "reviews"] as const;

/**
 * Only these top-level folders are ever served publicly. Anything else (e.g. a future
 * "kyc/" or "documents/" folder) is never reachable through the public file routes.
 */
// "returns" = damage-claim evidence photos (seller dashboard + buyer app render them via /files/returns/...).
// "notifications" = campaign photos (the phone fetches them with no token); only admins can upload there.
export const PUBLIC_FOLDERS: readonly string[] = [...IMAGE_FOLDERS, "returns", "notifications"];
export function isPublicKey(key: string): boolean {
  const first = String(key || "").replace(/^\/+/, "").split("/")[0];
  return PUBLIC_FOLDERS.includes(first);
}

// GET /files/<key> — public, streams a stored file (product images, logos).
// Keys are unguessable (timestamp + namespaced by owner), and served with a
// locked-down CSP so an uploaded SVG cannot run script on the API origin.
export const serveFile = asyncHandler(async (req: Request, res: Response) => {
  const key = (req.params as Record<string, string>)[0];
  if (!isSafeKey(key) || !isPublicKey(key)) {
    res.status(404).json({ error: "Not found" });
    return;
  }

  const object = await storageService.getObject(key);
  if (!object) {
    res.status(404).json({ error: "Not found" });
    return;
  }

  res.setHeader("Content-Type", object.contentType || "application/octet-stream");
  if (object.contentLength !== undefined) res.setHeader("Content-Length", String(object.contentLength));
  if (object.etag) res.setHeader("ETag", object.etag);
  // Keys include an upload timestamp, so content at a key never changes.
  res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");

  object.body.on("error", (err) => {
    console.error(`[Files] Stream failed for ${key}:`, err);
    res.destroy(err);
  });
  object.body.pipe(res);
});

// POST /uploads/image — multipart field "image"; seller or mobile-user JWT.
// Optional ?folder=products|logos|avatars (default "images"). Returns { url, key }.
export const uploadImageHandler = asyncHandler(async (req: Request, res: Response) => {
  if (!req.file) {
    res.status(400).json({ error: "No file uploaded (expected multipart field \"image\")" });
    return;
  }

  const sniffed = sniffImageMime(req.file.buffer);
  if (!sniffed) {
    res.status(400).json({ error: "Unsupported image. Allowed: JPEG, PNG, WebP, GIF" });
    return;
  }
  req.file.mimetype = sniffed;

  const requested = typeof req.query.folder === "string" ? req.query.folder : "images";
  if (!(IMAGE_FOLDERS as readonly string[]).includes(requested)) {
    res.status(400).json({ error: `Invalid folder. Allowed: ${IMAGE_FOLDERS.join(", ")}` });
    return;
  }

  // Namespace by owner: sellers/<id> or users/<id>.
  const entityId = req.seller ? `seller-${req.seller.id}` : req.user ? `user-${req.user.id}` : 'guest';

  const result = await uploadFile({ file: req.file, folder: requested, entityId });
  res.status(201).json({ url: result.url, key: result.key });
});

// POST /admin/notifications/media — multipart field "file"; notification admin only. Returns { url, key }.
export const uploadNotificationImageHandler = asyncHandler(async (req: Request, res: Response) => {
  const sniffed = req.file ? sniffImageMime(req.file.buffer) : null;
  if (!req.file || !sniffed) {
    res.status(400).json({ error: "Upload a JPEG, PNG, WebP or GIF image" });
    return;
  }
  req.file.mimetype = sniffed;
  const result = await uploadFile({ file: req.file, folder: "notifications", entityId: `admin-${req.admin!.id}` });
  res.status(201).json({ url: result.url, key: result.key });
});

/** Real type of a review/return media file from its magic bytes (never the client-supplied MIME). */
function sniffMediaMime(buf: Buffer): string | null {
  const img = sniffImageMime(buf);
  if (img) return img;
  if (!buf || buf.length < 12) return null;
  if (buf.slice(4, 8).toString("ascii") === "ftyp") {
    const brand = buf.slice(8, 12).toString("ascii");
    return brand === "qt  " ? "video/quicktime" : "video/mp4"; // mp4 / m4v / mov family
  }
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return "video/webm";
  return null;
}
const MEDIA_FOLDERS = ["reviews", "returns"] as const;

export const uploadMediaHandler = asyncHandler(async (req: Request, res: Response) => {
  if (!req.file) {
    res.status(400).json({ error: 'No media file uploaded (expected field "file")' });
    return;
  }
  const sniffed = sniffMediaMime(req.file.buffer);
  if (!sniffed) {
    res.status(400).json({ error: "Unsupported file. Allowed: JPEG, PNG, WebP, GIF, MP4, MOV, WebM" });
    return;
  }
  req.file.mimetype = sniffed;
  const requested = typeof req.query.folder === "string" ? req.query.folder : "reviews";
  if (!(MEDIA_FOLDERS as readonly string[]).includes(requested)) {
    res.status(400).json({ error: `Invalid folder. Allowed: ${MEDIA_FOLDERS.join(", ")}` });
    return;
  }
  const entityId = req.seller ? `seller-${req.seller.id}` : req.user ? `user-${req.user.id}` : "guest";
  const result = await uploadFile({ file: req.file, folder: requested, entityId });
  res.status(201).json({ url: result.url, key: result.key });
});
