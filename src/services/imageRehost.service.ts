import axios from "axios";
import http from "node:http";
import https from "node:https";
import { uploadFile } from "./upload.service";
import { safeLookup } from "../utils/ssrf";
import { EXT_BY_MIME, sniffImageMime } from "../utils/imageSniff";

/**
 * Copies product images from a seller's own links (their website, Shopify CDN...) into Cikka's storage,
 * so the photos keep working if the seller later moves or deletes the originals.
 *
 * Safety: the download only connects to public addresses (checked at connect time by safeLookup, so DNS
 * tricks and redirects to internal hosts fail), is size- and time-limited, and the file must really be
 * an image (magic bytes), never trusting the server's Content-Type.
 */
export const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
const TIMEOUT_MS = 12_000;
const MAX_REDIRECTS = 3;

const httpAgent = new http.Agent({ lookup: safeLookup as any, keepAlive: false });
const httpsAgent = new https.Agent({ lookup: safeLookup as any, keepAlive: false });

export class ImageDownloadError extends Error {}

/** Downloads one image safely. Throws ImageDownloadError with a short, seller-readable reason. */
export async function downloadImageSafe(url: string): Promise<{ buffer: Buffer; mime: string }> {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let res;
    try {
      res = await axios.get(current, {
        responseType: "arraybuffer",
        timeout: TIMEOUT_MS,
        maxContentLength: MAX_IMAGE_BYTES,
        maxBodyLength: MAX_IMAGE_BYTES,
        maxRedirects: 0,
        validateStatus: () => true,
        httpAgent, httpsAgent,
        headers: { "User-Agent": "CikkaImageImport/1.0", Accept: "image/*" },
      });
    } catch (e: any) {
      if (e?.code === "ESSRF" || /Blocked: host/.test(e?.message || "")) throw new ImageDownloadError("host is not allowed");
      if (/maxContentLength|exceeded/i.test(e?.message || "")) throw new ImageDownloadError("image is larger than 6 MB");
      throw new ImageDownloadError("could not be reached");
    }
    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      let next: URL;
      try { next = new URL(String(res.headers.location), current); } catch { throw new ImageDownloadError("bad redirect"); }
      if (next.protocol !== "http:" && next.protocol !== "https:") throw new ImageDownloadError("bad redirect");
      current = next.toString();
      continue;
    }
    if (res.status !== 200) throw new ImageDownloadError(`server answered ${res.status}`);
    const buffer = Buffer.from(res.data);
    if (buffer.length > MAX_IMAGE_BYTES) throw new ImageDownloadError("image is larger than 6 MB");
    const mime = sniffImageMime(buffer);
    if (!mime) throw new ImageDownloadError("not a JPEG, PNG, WebP or GIF image");
    return { buffer, mime };
  }
  throw new ImageDownloadError("too many redirects");
}

/** Our own stored files are served from /files/<folder>/...; those never need copying again. */
export const isAlreadyHosted = (url: string) => /\/files\/(products|images|logos)\//.test(url);

export interface RehostResult { urls: string[]; warnings: string[] }

/** Re-hosts each URL (max 3 at once). Images that fail are left out and reported, never saved as a fragile hotlink. */
export async function rehostImages(urls: string[], sellerId: string, cache: Map<string, string | null> = new Map()): Promise<RehostResult> {
  const out: (string | null)[] = new Array(urls.length).fill(null);
  const warnings: string[] = [];
  let next = 0;
  const worker = async () => {
    while (next < urls.length) {
      const i = next++;
      const url = urls[i];
      if (isAlreadyHosted(url)) { out[i] = url; continue; }
      if (cache.has(url)) { out[i] = cache.get(url) ?? null; if (out[i] === null) warnings.push(`Image skipped (${url.slice(0, 70)}): could not be copied`); continue; }
      try {
        const { buffer, mime } = await downloadImageSafe(url);
        const up = await uploadFile({
          file: { buffer, mimetype: mime, originalname: `import-${Date.now()}-${i}.${EXT_BY_MIME[mime] || "jpg"}`, size: buffer.length } as Express.Multer.File,
          folder: "products", entityId: `seller-${sellerId}`, public: true,
        });
        out[i] = result_url(up);
        cache.set(url, out[i]);
      } catch (e: any) {
        cache.set(url, null);
        warnings.push(`Image skipped (${url.slice(0, 70)}): ${e instanceof ImageDownloadError ? e.message : "could not be copied"}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, urls.length) }, worker));
  return { urls: out.filter((u): u is string => !!u), warnings };
}

const result_url = (r: { url: string }) => r.url;

// ── Background copy for products (used after a bulk / Shopify import and by a safety-net sweep) ──
import { prisma } from "../config/prisma";

const asUrlArray = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.length > 0) : []);
const isExternal = (u: string) => /^https?:\/\//i.test(u) && !isAlreadyHosted(u);

/**
 * Copies a product's external image links into Cikka's storage and swaps the URLs in place.
 * Images that cannot be copied keep their original link (the product is never left without a photo);
 * the sweep below retries them for a few days.
 */
export async function rehostProductImages(productId: string): Promise<{ copied: number; failed: number }> {
  const p = await prisma.product.findUnique({ where: { id: productId }, select: { id: true, sellerId: true, imageUrls: true } });
  if (!p) return { copied: 0, failed: 0 };
  const urls = asUrlArray(p.imageUrls);
  const todo = urls.filter(isExternal);
  if (todo.length === 0) return { copied: 0, failed: 0 };

  const cache = new Map<string, string | null>();
  await rehostImages(todo, p.sellerId, cache);
  const next = urls.map((u) => (cache.get(u) ? (cache.get(u) as string) : u));
  const copied = todo.filter((u) => !!cache.get(u)).length;
  if (copied > 0) await prisma.product.update({ where: { id: productId }, data: { imageUrls: next } });
  return { copied, failed: todo.length - copied };
}

let chain: Promise<void> = Promise.resolve();
/** Queues products for background copying, one at a time, without blocking the HTTP response. */
export function scheduleImageRehost(productIds: string[]): void {
  for (const id of productIds) {
    chain = chain
      .then(() => rehostProductImages(id).then(() => undefined))
      .catch((e) => console.warn(`[ImageRehost] product ${id}: ${e?.message || e}`));
  }
}

/** Safety net: recently changed products that still point at outside images (e.g. after a restart). */
export async function sweepExternalProductImages(limit = 20): Promise<{ checked: number; copied: number }> {
  const since = new Date(Date.now() - 3 * 24 * 3600_000);
  const recent = await prisma.product.findMany({
    where: { updatedAt: { gte: since } },
    select: { id: true, imageUrls: true },
    orderBy: { updatedAt: "desc" },
    take: 300,
  });
  const ids = recent.filter((p) => asUrlArray(p.imageUrls).some(isExternal)).slice(0, limit).map((p) => p.id);
  let copied = 0;
  for (const id of ids) copied += (await rehostProductImages(id).catch(() => ({ copied: 0 }))).copied;
  return { checked: ids.length, copied };
}
