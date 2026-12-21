import crypto from "node:crypto";
import axios from "axios";
import { prisma } from "../config/prisma";
import { config } from "../config/env";
import { decryptValue, encryptString } from "../utils/fieldEncryption";
import { applyDerivedVariants, stripHtml, type NormalizedRow } from "./productBulkImport.service";
import type { RawVariant } from "./productVariantsImport";

/**
 * Live Shopify link (OAuth). A seller connects their store once; "Import products" then reads the catalogue
 * through Shopify's Admin GraphQL API and feeds it through the same validation / variants / photo-copy
 * pipeline as the CSV import (nothing goes live without admin approval).
 *
 * Env: SHOPIFY_API_KEY, SHOPIFY_API_SECRET (from the Shopify Partner Dashboard app),
 *      SHOPIFY_APP_URL (public https URL of THIS backend, e.g. https://api.cikka.club),
 *      optional SHOPIFY_SCOPES (default read_products,read_inventory), SHOPIFY_API_VERSION.
 */
export const shopifyConfig = () => ({
  apiKey: process.env.SHOPIFY_API_KEY || "",
  apiSecret: process.env.SHOPIFY_API_SECRET || "",
  appUrl: (process.env.SHOPIFY_APP_URL || process.env.API_PUBLIC_URL || "").replace(/\/+$/, ""),
  scopes: process.env.SHOPIFY_SCOPES || "read_products,read_inventory",
  apiVersion: process.env.SHOPIFY_API_VERSION || "2026-10",
});
export const shopifyConfigured = () => { const c = shopifyConfig(); return !!(c.apiKey && c.apiSecret && c.appUrl); };

export class ShopifyError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

const SHOP_RE = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;
/** Accepts "my-store", "my-store.myshopify.com" or a pasted admin URL; returns the canonical domain or null. */
export function normalizeShop(input: string): string | null {
  let s = String(input || "").trim().toLowerCase().replace(/^https?:\/\//, "").split("/")[0];
  if (s.startsWith("admin.shopify.com")) return null; // new admin URLs do not contain the shop domain
  if (s && !s.includes(".")) s = `${s}.myshopify.com`;
  return SHOP_RE.test(s) ? s : null;
}

// ── state (CSRF protection + ties the callback to the seller who started it) ──
const b64 = (x: Buffer | string) => Buffer.from(x).toString("base64url");
const stateSecret = () => `${config.jwtSecret}:shopify-state`;
const sign = (p: string) => crypto.createHmac("sha256", stateSecret()).update(p).digest("base64url");
export function makeState(sellerId: string, shop: string, now = Date.now()): string {
  const p = b64(JSON.stringify({ s: sellerId, shop, n: crypto.randomBytes(8).toString("hex"), exp: now + 10 * 60_000 }));
  return `${p}.${sign(p)}`;
}
export function readState(state: string, now = Date.now()): { sellerId: string; shop: string } | null {
  const [p, sig] = String(state || "").split(".");
  if (!p || !sig) return null;
  const want = sign(p);
  const a = Buffer.from(sig), b = Buffer.from(want);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const d = JSON.parse(Buffer.from(p, "base64url").toString());
    return d.exp > now ? { sellerId: String(d.s), shop: String(d.shop) } : null;
  } catch { return null; }
}

export function buildInstallUrl(sellerId: string, rawShop: string): string {
  if (!shopifyConfigured()) throw new ShopifyError(503, "Shopify connection is not set up on this server yet");
  const shop = normalizeShop(rawShop);
  if (!shop) throw new ShopifyError(400, "Enter your store's .myshopify.com address (e.g. my-store.myshopify.com)");
  const c = shopifyConfig();
  const q = new URLSearchParams({
    client_id: c.apiKey, scope: c.scopes, redirect_uri: `${c.appUrl}/api/shopify/callback`, state: makeState(sellerId, shop),
  });
  return `https://${shop}/admin/oauth/authorize?${q.toString()}`;
}

/** Shopify signs OAuth redirects: hex HMAC-SHA256 over the sorted query string without `hmac`. */
export function verifyOAuthHmac(query: Record<string, any>, secret = shopifyConfig().apiSecret): boolean {
  const { hmac, ...rest } = query;
  if (!hmac || !secret) return false;
  const msg = Object.keys(rest).sort().map((k) => `${k}=${Array.isArray(rest[k]) ? rest[k].join(",") : rest[k]}`).join("&");
  const want = crypto.createHmac("sha256", secret).update(msg).digest("hex");
  const a = Buffer.from(String(hmac)), b = Buffer.from(want);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Shopify signs webhooks: base64 HMAC-SHA256 of the raw body in X-Shopify-Hmac-Sha256. */
export function verifyWebhookHmac(raw: Buffer | undefined, header: string | undefined, secret = shopifyConfig().apiSecret): boolean {
  if (!raw || !header || !secret) return false;
  const want = crypto.createHmac("sha256", secret).update(raw).digest("base64");
  const a = Buffer.from(header), b = Buffer.from(want);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** OAuth callback: verifies everything, swaps the code for a token and stores it encrypted. */
export async function completeInstall(query: Record<string, any>): Promise<{ sellerId: string; shop: string }> {
  if (!shopifyConfigured()) throw new ShopifyError(503, "Shopify connection is not set up on this server");
  if (!verifyOAuthHmac(query)) throw new ShopifyError(400, "Invalid Shopify signature");
  const shop = normalizeShop(String(query.shop || ""));
  const st = readState(String(query.state || ""));
  if (!shop || !st || st.shop !== shop) throw new ShopifyError(400, "This connection link has expired. Please try again");
  const c = shopifyConfig();
  const res = await axios.post(`https://${shop}/admin/oauth/access_token`, { client_id: c.apiKey, client_secret: c.apiSecret, code: query.code }, { timeout: 15_000, validateStatus: () => true });
  const token = res.data?.access_token;
  if (res.status !== 200 || !token) throw new ShopifyError(502, "Shopify did not accept the connection. Please try again");
  const data = { shop, accessToken: encryptString(String(token)), scope: String(res.data?.scope || "") };
  await prisma.shopifyConnection.upsert({ where: { sellerId: st.sellerId }, update: data, create: { sellerId: st.sellerId, ...data } });
  return { sellerId: st.sellerId, shop };
}

export async function getConnection(sellerId: string) {
  return prisma.shopifyConnection.findUnique({ where: { sellerId } });
}

// ── product fetch (GraphQL) ───────────────────────────────────────────────────
const PRODUCTS_QUERY = `query Products($cursor: String) {
  products(first: 50, after: $cursor, sortKey: ID) {
    pageInfo { hasNextPage endCursor }
    nodes {
      handle title descriptionHtml vendor productType status
      options { name }
      images(first: 8) { nodes { url } }
      variants(first: 100) { nodes {
        sku price compareAtPrice inventoryQuantity
        selectedOptions { name value }
        inventoryItem { measurement { weight { unit value } } }
      } }
    }
  }
}`;

export interface ShopifyProductNode {
  handle: string; title: string; descriptionHtml?: string; vendor?: string; productType?: string; status?: string;
  options?: { name: string }[];
  images?: { nodes: { url: string }[] };
  variants?: { nodes: Array<{
    sku?: string; price?: string; compareAtPrice?: string | null; inventoryQuantity?: number | null;
    selectedOptions?: { name: string; value: string }[];
    inventoryItem?: { measurement?: { weight?: { unit?: string; value?: number } | null } | null } | null;
  }> };
}

export async function fetchShopifyProducts(shop: string, accessToken: string, max = 500): Promise<ShopifyProductNode[]> {
  const c = shopifyConfig();
  const out: ShopifyProductNode[] = [];
  let cursor: string | null = null;
  while (out.length < max) {
    const res: any = await axios.post(
      `https://${shop}/admin/api/${c.apiVersion}/graphql.json`,
      { query: PRODUCTS_QUERY, variables: { cursor } },
      { headers: { "X-Shopify-Access-Token": accessToken, "Content-Type": "application/json" }, timeout: 30_000, validateStatus: () => true },
    );
    if (res.status === 401 || res.status === 403) throw new ShopifyError(401, "Shopify no longer allows access. Please reconnect your store");
    if (res.status !== 200 || res.data?.errors) throw new ShopifyError(502, "Could not read products from Shopify. Please try again");
    const page = res.data?.data?.products;
    out.push(...(page?.nodes || []));
    if (!page?.pageInfo?.hasNextPage) break;
    cursor = page.pageInfo.endCursor;
  }
  return out.slice(0, max);
}

const GRAMS: Record<string, number> = { GRAMS: 1, KILOGRAMS: 1000, POUNDS: 453.592, OUNCES: 28.3495 };
export function weightToGrams(w?: { unit?: string; value?: number } | null): string {
  if (!w || !Number.isFinite(w.value) || !(w.value! > 0)) return "";
  const f = GRAMS[String(w.unit || "").toUpperCase()];
  return f ? String(Math.round(w.value! * f)) : "";
}

const money = (v?: string | null) => (v ? String(v).replace(/,/g, "") : "");

/** Shopify product -> the importer's normalized row (+ variants). */
export function shopifyProductToRow(p: ShopifyProductNode, rowNumber: number): NormalizedRow {
  const vs = p.variants?.nodes || [];
  const first = vs[0];
  const optionNames = (p.options || []).map((o) => o.name);
  const raws: RawVariant[] = vs.map((v) => ({
    options: optionNames.map((n) => v.selectedOptions?.find((o) => o.name === n)?.value || ""),
    price: Number(money(v.price)), compareAt: v.compareAtPrice ? Number(money(v.compareAtPrice)) : undefined,
    qty: Number(v.inventoryQuantity || 0),
  }));
  const warnings = ["GST slab defaulted to 18% and return policy to 7_DAY_RETURN (not in this export) - review before approval"];
  const sku = (first?.sku || "").trim() || p.handle.toUpperCase();
  if (!first?.sku) warnings.push("No SKU on the Shopify product - used the product handle as SKU");
  let mrp = money(first?.compareAtPrice);
  if (mrp && Number(mrp) < Number(money(first?.price))) mrp = "";
  const row: NormalizedRow = {
    rowNumber, warnings,
    fields: {
      sku, name: p.title, brand: p.vendor || "", category: p.productType || "",
      description: stripHtml(p.descriptionHtml || ""), mrp, price: money(first?.price),
      stock_qty: String(first?.inventoryQuantity ?? ""),
      weight_grams: weightToGrams(first?.inventoryItem?.measurement?.weight),
      return_policy: "7_DAY_RETURN", gst_slab: "18",
      image_urls: [...new Set((p.images?.nodes || []).map((i) => i.url))].join("|"), status: "DRAFT",
    },
  };
  applyDerivedVariants(row, optionNames, raws);
  return row;
}

export async function loadStoreRows(sellerId: string): Promise<{ shop: string; rows: NormalizedRow[] }> {
  const conn = await getConnection(sellerId);
  if (!conn) throw new ShopifyError(409, "Connect your Shopify store first");
  let token: string;
  try { token = String(decryptValue(conn.accessToken)); } catch { throw new ShopifyError(409, "Please reconnect your Shopify store"); }
  const products = await fetchShopifyProducts(conn.shop, token, 500);
  if (products.length === 0) throw new ShopifyError(404, "No products were found in this Shopify store");
  return { shop: conn.shop, rows: products.map((p, i) => shopifyProductToRow(p, i + 2)) };
}
