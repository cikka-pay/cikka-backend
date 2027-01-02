import crypto from "node:crypto";
import axios from "axios";
import { prisma } from "../config/prisma";
import { config } from "../config/env";
import { decryptValue, encryptString } from "../utils/fieldEncryption";
import { ALLOWED_CATEGORIES, applyDerivedVariants, parseRowFields, stripHtml, type NormalizedRow } from "./productBulkImport.service";
import type { RawVariant } from "./productVariantsImport";

/**
 * Live Shopify link (OAuth). A seller connects their store once; "Import products" then reads the catalogue
 * through Shopify's Admin GraphQL API and feeds it through the same validation / variants / photo-copy
 * pipeline as the CSV import (nothing goes live without admin approval).
 *
 * Env: SHOPIFY_API_KEY, SHOPIFY_API_SECRET (from the Shopify Partner Dashboard app),
 *      SHOPIFY_APP_URL (public https URL of THIS backend, e.g. https://api.cikka.club),
 *      optional SHOPIFY_SCOPES (default read_products,read_inventory,write_orders), SHOPIFY_API_VERSION.
 */
export const shopifyConfig = () => ({
  apiKey: process.env.SHOPIFY_API_KEY || "",
  apiSecret: process.env.SHOPIFY_API_SECRET || "",
  appUrl: (process.env.SHOPIFY_APP_URL || process.env.API_PUBLIC_URL || "").replace(/\/+$/, ""),
  scopes: process.env.SHOPIFY_SCOPES || "read_products,read_inventory,write_orders",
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
  // expiring=1: Shopify rejects permanent offline tokens from new public apps.
  const res = await axios.post(`https://${shop}/admin/oauth/access_token`, { client_id: c.apiKey, client_secret: c.apiSecret, code: query.code, expiring: 1 }, { timeout: 15_000, validateStatus: () => true });
  if (res.status !== 200 || !res.data?.access_token) throw new ShopifyError(502, "Shopify did not accept the connection. Please try again");
  const data = { shop, ...tokenFields(res.data), scope: String(res.data?.scope || "") };
  try {
    await prisma.shopifyConnection.upsert({ where: { sellerId: st.sellerId }, update: data, create: { sellerId: st.sellerId, ...data } });
  } catch (e: any) {
    if (e?.code === "P2002") throw new ShopifyError(409, "This Shopify store is already connected to another Cikka seller account");
    throw e;
  }
  return { sellerId: st.sellerId, shop };
}

// ── tokens ────────────────────────────────────────────────────────────────────
const RENEW_EARLY_MS = 5 * 60_000;
const RECONNECT = "Please reconnect your Shopify store";

/** Token response -> the encrypted columns we store. */
function tokenFields(d: any, now = Date.now()) {
  const at = (sec: unknown) => (Number(sec) > 0 ? new Date(now + Number(sec) * 1000) : null);
  return {
    accessToken: encryptString(String(d.access_token)),
    refreshToken: d.refresh_token ? encryptString(String(d.refresh_token)) : null,
    accessTokenExpiresAt: at(d.expires_in),
    refreshTokenExpiresAt: at(d.refresh_token_expires_in),
  };
}

const decrypt = (v: string) => {
  try { return String(decryptValue(v)); } catch { throw new ShopifyError(409, RECONNECT); }
};

type Connection = NonNullable<Awaited<ReturnType<typeof getConnection>>>;
const renewing = new Map<string, Promise<string>>();

/** A usable access token, renewed first when it is about to expire. */
export async function getAccessToken(conn: Connection): Promise<string> {
  const expires = conn.accessTokenExpiresAt?.getTime();
  if (!expires || expires - Date.now() > RENEW_EARLY_MS) return decrypt(conn.accessToken);
  // One renewal at a time per seller: each refresh replaces the token pair.
  let job = renewing.get(conn.sellerId);
  if (!job) {
    job = renewToken(conn).finally(() => renewing.delete(conn.sellerId));
    renewing.set(conn.sellerId, job);
  }
  return job;
}

async function renewToken(conn: Connection): Promise<string> {
  if (!conn.refreshToken) throw new ShopifyError(409, RECONNECT);
  const c = shopifyConfig();
  const res = await axios.post(
    `https://${conn.shop}/admin/oauth/access_token`,
    new URLSearchParams({ client_id: c.apiKey, client_secret: c.apiSecret, grant_type: "refresh_token", refresh_token: decrypt(conn.refreshToken) }).toString(),
    { headers: { "Content-Type": "application/x-www-form-urlencoded" }, timeout: 15_000, validateStatus: () => true },
  );
  if (res.status === 400 || res.status === 401) throw new ShopifyError(409, RECONNECT);
  if (res.status !== 200 || !res.data?.access_token) throw new ShopifyError(502, "Could not reach Shopify. Please try again");
  await prisma.shopifyConnection.updateMany({ where: { sellerId: conn.sellerId }, data: tokenFields(res.data) });
  return String(res.data.access_token);
}

export async function getConnection(sellerId: string) {
  return prisma.shopifyConnection.findUnique({ where: { sellerId } });
}

// ── product fetch (GraphQL) ───────────────────────────────────────────────────
// Shopify rejects a query costing more than 1,000 points, so the nested page sizes stay small and
// products with more variants are completed with follow-up pages.
const VARIANT_FIELDS = `
  pageInfo { hasNextPage endCursor }
  nodes {
    id sku price compareAtPrice inventoryQuantity
    selectedOptions { name value }
    inventoryItem { id tracked measurement { weight { unit value } } }
  }`;

const PRODUCTS_QUERY = `query Products($cursor: String) {
  products(first: 5, after: $cursor, sortKey: ID) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id handle title descriptionHtml vendor productType status
      category { fullName }
      options { name }
      images(first: 8) { nodes { url } }
      variants(first: 20) {${VARIANT_FIELDS} }
    }
  }
}`;

const VARIANTS_QUERY = `query Variants($id: ID!, $cursor: String) {
  product(id: $id) { variants(first: 100, after: $cursor) {${VARIANT_FIELDS} } }
}`;

type PageInfo = { hasNextPage?: boolean; endCursor?: string | null };

export interface ShopifyProductNode {
  id?: string;
  handle: string; title: string; descriptionHtml?: string; vendor?: string; productType?: string; status?: string;
  category?: { fullName?: string } | null;
  options?: { name: string }[];
  images?: { nodes: { url: string }[] };
  variants?: { pageInfo?: PageInfo; nodes: Array<{
    id?: string; sku?: string; price?: string; compareAtPrice?: string | null; inventoryQuantity?: number | null;
    selectedOptions?: { name: string; value: string }[];
    inventoryItem?: { id?: string; tracked?: boolean; measurement?: { weight?: { unit?: string; value?: number } | null } | null } | null;
  }> };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MAX_THROTTLE_RETRIES = 6;

/** One GraphQL call; waits and retries while Shopify says we are going too fast. */
export async function graphql(shop: string, accessToken: string, query: string, variables: Record<string, unknown>): Promise<any> {
  const c = shopifyConfig();
  for (let attempt = 0; ; attempt++) {
    const res: any = await axios.post(
      `https://${shop}/admin/api/${c.apiVersion}/graphql.json`,
      { query, variables },
      { headers: { "X-Shopify-Access-Token": accessToken, "Content-Type": "application/json" }, timeout: 30_000, validateStatus: () => true },
    );
    if (res.status === 401 || res.status === 403) throw new ShopifyError(401, "Shopify no longer allows access. Please reconnect your store");
    const errors: any[] = Array.isArray(res.data?.errors) ? res.data.errors : [];
    const throttled = res.status === 429 || errors.some((e) => e?.extensions?.code === "THROTTLED");
    if (throttled && attempt < MAX_THROTTLE_RETRIES) { await sleep(1000 * (attempt + 1)); continue; }
    if (res.status !== 200 || res.data?.errors) {
      console.warn(`[Shopify] GraphQL failed for ${shop}: HTTP ${res.status} ${errors.map((e) => e?.message).join("; ")}`);
      throw new ShopifyError(502, "Shopify could not complete the request. Please try again");
    }
    return res.data?.data;
  }
}

export async function fetchShopifyProducts(shop: string, accessToken: string, max = 500): Promise<ShopifyProductNode[]> {
  const out: ShopifyProductNode[] = [];
  let cursor: string | null = null;
  while (out.length < max) {
    const page: any = (await graphql(shop, accessToken, PRODUCTS_QUERY, { cursor }))?.products;
    for (const p of (page?.nodes || []) as ShopifyProductNode[]) {
      let info = p.variants?.pageInfo;
      while (p.id && info?.hasNextPage) {
        const more: any = (await graphql(shop, accessToken, VARIANTS_QUERY, { id: p.id, cursor: info.endCursor }))?.product?.variants;
        p.variants!.nodes.push(...(more?.nodes || []));
        info = more?.pageInfo;
      }
      out.push(p);
    }
    if (!page?.pageInfo?.hasNextPage) break;
    cursor = page.pageInfo.endCursor;
  }
  return out.slice(0, max);
}

const PRODUCT_QUERY = `query Product($id: ID!) {
  product(id: $id) {
    id handle title descriptionHtml vendor productType status
    category { fullName }
    options { name }
    images(first: 8) { nodes { url } }
    variants(first: 100) {${VARIANT_FIELDS} }
  }
}`;

export async function fetchShopifyProduct(shop: string, accessToken: string, id: string): Promise<ShopifyProductNode | null> {
  const p: ShopifyProductNode | null = (await graphql(shop, accessToken, PRODUCT_QUERY, { id }))?.product ?? null;
  let info = p?.variants?.pageInfo;
  while (p && info?.hasNextPage) {
    const more: any = (await graphql(shop, accessToken, VARIANTS_QUERY, { id, cursor: info.endCursor }))?.product?.variants;
    p.variants!.nodes.push(...(more?.nodes || []));
    info = more?.pageInfo;
  }
  return p;
}

// ── category ──────────────────────────────────────────────────────────────────
const TAXONOMY_ROOTS: Record<string, string> = {
  "apparel & accessories": "Fashion", "luggage & bags": "Fashion", "health & beauty": "Beauty",
  electronics: "Electronics", "home & garden": "Home", furniture: "Home",
};
const TYPE_KEYWORDS: Array<[string, RegExp]> = [
  ["Beauty", /\b(beauty|cosmetic|skin ?care|hair ?care|makeup|perfume|fragrance|lipstick|serum|moisturi[sz]er|shampoo)s?\b/i],
  ["Electronics", /\b(electronic|earbud|earphone|headphone|speaker|charger|smart ?watch|mobile|phone|laptop|camera)s?\b/i],
  ["Home", /\b(home|kitchen|furniture|decor|bedding|bedsheet|cookware|lamp)s?\b/i],
  ["Fashion", /\b(shirt|t-?shirt|tee|hoodie|sweatshirt|dress|jeans?|trouser|pant|kurta|saree|shoe|sneaker|footwear|apparel|clothing|jewell?ery|watch|bag|wallet|sunglass|sunglasses)(e?s)?\b/i],
];

/**
 * Cikka has a fixed category list; Shopify "product type" is free text. Order: an exact Cikka name, then
 * Shopify's standard category, then keywords. Unknown types are returned unchanged so the row is flagged.
 */
export function mapShopifyCategory(productType?: string, taxonomy?: string): string {
  const type = (productType || "").trim();
  const exact = ALLOWED_CATEGORIES.find((a) => a.toLowerCase() === type.toLowerCase());
  if (exact) return exact;
  const root = TAXONOMY_ROOTS[(taxonomy || "").split(">")[0].trim().toLowerCase()];
  if (root) return root;
  return TYPE_KEYWORDS.find(([, re]) => re.test(type))?.[0] ?? type;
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
      sku, name: p.title, brand: p.vendor || "", category: mapShopifyCategory(p.productType, p.category?.fullName),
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

/**
 * Values the seller picks on the preview screen for products whose Shopify data Cikka cannot use:
 * one per product (`overrides`, keyed by SKU), else the default for all. They fill only the gaps:
 * a category or weight that is already fine is never replaced.
 */
export function applyImportDefaults(rows: NormalizedRow[], input: { defaultCategory?: unknown; defaultWeightGrams?: unknown; overrides?: unknown }): NormalizedRow[] {
  const pickCategory = (v: unknown) => ALLOWED_CATEGORIES.find((c) => c === v);
  const pickWeight = (v: unknown) => { const g = Math.round(Number(v)); return g > 0 && g <= 100_000 ? String(g) : ""; };
  const own = new Map<string, { category?: unknown; weightGrams?: unknown }>(
    Object.entries((input?.overrides ?? {}) as Record<string, any>).map(([sku, v]) => [sku.toUpperCase(), v ?? {}]),
  );
  const defaultCategory = pickCategory(input?.defaultCategory);
  const defaultWeight = pickWeight(input?.defaultWeightGrams);
  if (!defaultCategory && !defaultWeight && own.size === 0) return rows;
  return rows.map((row) => {
    const o = own.get(String(row.fields.sku || "").trim().toUpperCase());
    const category = pickCategory(o?.category) ?? defaultCategory;
    const weight = pickWeight(o?.weightGrams) || defaultWeight;
    const bad = new Set(parseRowFields(row.fields).errors.map((e) => e.column));
    const fields = { ...row.fields };
    const warnings = [...row.warnings];
    if (category && bad.has("category")) { fields.category = category; warnings.push(`Category set to ${category} (your choice)`); }
    if (weight && !fields.weight_grams) { fields.weight_grams = weight; warnings.push(`Weight set to ${weight} g (your choice)`); }
    return { ...row, fields, warnings };
  });
}

// Onboarding offers its own category names; map them to the product categories.
const ONBOARDING_CATEGORIES: Record<string, string> = {
  cosmetics: "Beauty", perfumes: "Beauty", skincare: "Beauty", makeup: "Beauty", beauty: "Beauty",
  fashion: "Fashion", bags: "Fashion", shoeswear: "Fashion", footwear: "Fashion", jewelry: "Fashion",
  electronics: "Electronics", lifestyle: "Lifestyle", home: "Home", "home & living": "Home",
};

/** Product categories this seller sells in, from onboarding. All of them when nothing usable is recorded. */
export function sellerImportCategories(onboarding?: { productCategories?: unknown; businessCategory?: string | null } | null): string[] {
  let list: unknown = onboarding?.productCategories;
  if (typeof list === "string") { try { list = JSON.parse(list); } catch { list = [list]; } }
  const picked = Array.isArray(list) && list.length ? list : [onboarding?.businessCategory];
  const mapped = picked.map((c) => ONBOARDING_CATEGORIES[String(c ?? "").trim().toLowerCase()]).filter(Boolean);
  return mapped.length ? [...new Set(mapped)] : [...ALLOWED_CATEGORIES];
}

/** Which of category / weight a store row is missing, keyed by row number. */
export function importGaps(rows: NormalizedRow[]): Map<number, { category: boolean; weight: boolean }> {
  return new Map(rows.map((row) => {
    const bad = new Set(parseRowFields(row.fields).errors.map((e) => e.column));
    return [row.rowNumber, { category: bad.has("category"), weight: bad.has("weight_grams") && !row.fields.weight_grams }];
  }));
}

export async function loadStoreRows(sellerId: string): Promise<{ shop: string; rows: NormalizedRow[] }> {
  const conn = await getConnection(sellerId);
  if (!conn) throw new ShopifyError(409, "Connect your Shopify store first");
  const token = await getAccessToken(conn);
  const products = await fetchShopifyProducts(conn.shop, token, 500);
  if (products.length === 0) throw new ShopifyError(404, "No products were found in this Shopify store");
  return { shop: conn.shop, rows: products.map((p, i) => shopifyProductToRow(p, i + 2)) };
}
