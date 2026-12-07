import { Request, Response } from "express";
import { asyncHandler } from "../utils/asyncHandler";
import { storageService } from "../external";
import { isSafeKey } from "../external/storage/storage.utils";
import { uploadFile } from "../services/upload.service";

// Folders a client may upload into via POST /uploads/image.
const IMAGE_FOLDERS = ["images", "products", "logos", "avatars", "reviews"] as const;

/**
 * Only these top-level folders are ever served publicly. Anything else (e.g. a future
 * "kyc/" or "documents/" folder) is never reachable through the public file routes.
 */
export const PUBLIC_FOLDERS: readonly string[] = IMAGE_FOLDERS;
export function isPublicKey(key: string): boolean {
  const first = String(key || "").replace(/^\/+/, "").split("/")[0];
  return PUBLIC_FOLDERS.includes(first);
}

/** Verify the real file type from magic bytes instead of trusting the client MIME. */
function sniffImageMime(buf: Buffer): string | null {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buf.slice(0, 4).toString("ascii") === "RIFF" && buf.slice(8, 12).toString("ascii") === "WEBP") return "image/webp";
  const gif = buf.slice(0, 6).toString("ascii");
  if (gif === "GIF87a" || gif === "GIF89a") return "image/gif";
  return null;
}

/**
 * Only these top-level folders are ever served publicly. Anything else (e.g. a future
 * "kyc/" or "documents/" folder) is never reachable through the public file routes.
 */
export const PUBLIC_FOLDERS: readonly string[] = IMAGE_FOLDERS;
export function isPublicKey(key: string): boolean {
  const first = String(key || "").replace(/^\/+/, "").split("/")[0];
  return PUBLIC_FOLDERS.includes(first);
}

/** Verify the real file type from magic bytes instead of trusting the client MIME. */
function sniffImageMime(buf: Buffer): string | null {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buf.slice(0, 4).toString("ascii") === "RIFF" && buf.slice(8, 12).toString("ascii") === "WEBP") return "image/webp";
  const gif = buf.slice(0, 6).toString("ascii");
  if (gif === "GIF87a" || gif === "GIF89a") return "image/gif";
  return null;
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

export const uploadMediaHandler = asyncHandler(async (req: Request, res: Response) => {
  if (!req.file) {
    res.status(400).json({ error: 'No media file uploaded (expected field "file")' });
    return;
  }
  const requested = typeof req.query.folder === "string" ? req.query.folder : "reviews";
  const entityId = req.seller ? `seller-${req.seller.id}` : req.user ? `user-${req.user.id}` : "guest";
  const result = await uploadFile({ file: req.file, folder: requested, entityId });
  res.status(201).json({ url: result.url, key: result.key });
});
