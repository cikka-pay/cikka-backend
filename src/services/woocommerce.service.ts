/**
 * WooCommerce link. The seller pastes a REST API key pair (WooCommerce > Settings > Advanced > REST API,
 * Read/Write). Products, stock and orders then sync the same way as Shopify.
 */
import crypto from "node:crypto";
import https from "node:https";
import axios from "axios";
import { prisma } from "../config/prisma";
import { safeLookup, isPrivateAddress } from "../utils/ssrf";
import { decryptValue, encryptString } from "../utils/fieldEncryption";
import { applyDerivedVariants, ALLOWED_CATEGORIES, stripHtml, type NormalizedRow } from "./productBulkImport.service";
import type { RawVariant } from "./productVariantsImport";
import { NeedsAttention, registerStoreAdapter, type ExternalProduct, type StoreAdapter } from "./storeSync.service";

export class WooError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

/** https only, a real hostname only (no IPs, ports or credentials): this URL is fetched by our server. */
export function normalizeSiteUrl(input: string): string | null {
  let s = String(input || "").trim();
  if (s && !/^https?:\/\//i.test(s)) s = `https://${s}`;
  try {
    const u = new URL(s);
    const host = u.hostname.replace(/^\[|\]$/g, "");
    if (u.protocol !== "https:" || u.username || u.password || u.port || !host.includes(".")) return null;
    if (/^[\d.]+$/.test(host) && isPrivateAddress(host)) return null;
    if (/^[\d.]+$/.test(host) || host.includes(":")) return null;
    return `https://${host}${u.pathname.replace(/\/+$/, "")}`;
  } catch { return null; }
}

const agent = new https.Agent({ lookup: safeLookup as any });

type Creds = { siteUrl: string; key: string; secret: string };

async function call<T = any>(c: Creds, method: "get" | "post" | "put", path: string, data?: unknown): Promise<T> {
  let res;
  try {
    res = await axios.request({
      method, url: `${c.siteUrl}/wp-json/wc/v3${path}`, data, auth: { username: c.key, password: c.secret },
      httpsAgent: agent, maxRedirects: 0, proxy: false, timeout: 30_000, maxContentLength: 10 * 1024 * 1024, validateStatus: () => true,
    });
  } catch (e: any) {
    throw new WooError(502, "Could not reach your WooCommerce site");
  }
  if (res.status === 401 || res.status === 403) throw new WooError(401, "WooCommerce rejected the API key. It needs Read/Write access");
  if (res.status >= 300 || typeof res.data !== "object") throw new WooError(502, `WooCommerce answered with an error (HTTP ${res.status})`);
  return res.data as T;
}

export const getWooConnection = (sellerId: string) => prisma.wooConnection.findUnique({ where: { sellerId } });

async function creds(sellerId: string): Promise<Creds> {
  const conn = await getWooConnection(sellerId);
  if (!conn) throw new NeedsAttention("your WooCommerce store is not connected");
  return { siteUrl: conn.siteUrl, key: String(decryptValue(conn.consumerKey)), secret: String(decryptValue(conn.consumerSecret)) };
}

export async function connectWoo(sellerId: string, input: { siteUrl?: string; consumerKey?: string; consumerSecret?: string }, apiUrl: string) {
  const siteUrl = normalizeSiteUrl(String(input.siteUrl || ""));
  const key = String(input.consumerKey || "").trim();
  const secret = String(input.consumerSecret || "").trim();
  if (!siteUrl) throw new WooError(400, "Enter your store's https address (e.g. https://mystore.com)");
  if (!key.startsWith("ck_") || !secret.startsWith("cs_")) throw new WooError(400, "Paste the consumer key (ck_...) and secret (cs_...)");
  const c = { siteUrl, key, secret };
  await call(c, "get", "/products?per_page=1");

  const data = { siteUrl, consumerKey: encryptString(key), consumerSecret: encryptString(secret), webhookSecret: crypto.randomBytes(24).toString("hex") };
  let conn;
  try {
    conn = await prisma.wooConnection.upsert({ where: { sellerId }, update: data, create: { sellerId, ...data } });
  } catch (e: any) {
    if (e?.code === "P2002") throw new WooError(409, "This store is already connected to another Cikka seller account");
    throw e;
  }
  // Instant updates. The periodic sync still covers us if the store refuses.
  let webhooks = true;
  if (apiUrl) {
    for (const topic of ["product.updated", "product.created"]) {
      await call(c, "post", "/webhooks", { name: `Cikka ${topic}`, topic, secret: data.webhookSecret, delivery_url: `${apiUrl}/api/woocommerce/webhooks/${conn.id}` })
        .catch(() => { webhooks = false; });
    }
  } else webhooks = false;
  return { siteUrl, webhooks };
}

export function verifyWooSignature(raw: Buffer | undefined, header: string | undefined, secret: string): boolean {
  if (!raw || !header) return false;
  const want = crypto.createHmac("sha256", secret).update(raw).digest("base64");
  const a = Buffer.from(header), b = Buffer.from(want);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const GRAMS: Record<string, number> = { g: 1, kg: 1000, lbs: 453.592, oz: 28.3495 };
const optionName = (n: string) => (/^colou?r$/i.test(n) ? "Color" : n);

export function wooToExternal(p: any, variations: any[], weightUnit = "kg"): ExternalProduct {
  const names: string[] = (p.attributes || []).filter((a: any) => a.variation).map((a: any) => String(a.name));
  const valueOf = (v: any, n: string) => String((v.attributes || []).find((a: any) => a.name === n)?.option || "");
  const parts = variations.length ? variations : [p];
  const qty = (v: any) => (v.manage_stock === true ? Number(v.stock_quantity || 0) : Number(p.stock_quantity || 0));
  const warnings = ["GST slab defaulted to 18% and return policy to 7_DAY_RETURN - review before approval"];
  const raws: RawVariant[] = variations.map((v) => ({
    options: names.map((n) => valueOf(v, n)),
    price: Number(v.price || 0),
    compareAt: v.regular_price ? Number(v.regular_price) : undefined,
    qty: qty(v),
  }));
  const first = parts[0];
  const weight = Number(first.weight || p.weight || 0) * (GRAMS[weightUnit] ?? 1000);
  const category = ALLOWED_CATEGORIES.find((c) => (p.categories || []).some((x: any) => String(x.name).toLowerCase() === c.toLowerCase()));
  const stock = p.manage_stock ? String(p.stock_quantity ?? 0) : variations.length ? String(parts.reduce((s, v) => s + qty(v), 0)) : "";
  const price = String(first.price || p.price || "");
  const row: NormalizedRow = {
    rowNumber: 2,
    warnings,
    fields: {
      sku: String(p.sku || `WOO-${p.id}`),
      name: String(p.name || ""),
      category: category || String(p.categories?.[0]?.name || ""),
      description: stripHtml(String(p.description || p.short_description || "")),
      price,
      mrp: Number(first.regular_price) >= Number(price) ? String(first.regular_price) : "",
      stock_qty: stock,
      weight_grams: weight > 0 ? String(Math.round(weight)) : "",
      return_policy: "7_DAY_RETURN",
      gst_slab: "18",
      image_urls: (p.images || []).map((i: any) => i.src).join("|"),
      status: "DRAFT",
    },
  };
  if (variations.length) applyDerivedVariants(row, names.map(optionName), raws);
  // Variations either count their own stock (true), share the parent's ("parent"), or nobody counts it.
  const outOfStock = p.stock_status === "outofstock";
  const ownStock = variations.length > 0 && variations.every((v) => v.manage_stock === true);
  const sharedStock = outOfStock ? 0 : !ownStock && p.manage_stock === true ? Number(p.stock_quantity || 0) : undefined;
  if (sharedStock !== undefined) row.fields.stock_qty = String(sharedStock);
  return {
    externalId: String(p.id),
    row,
    sharedStock,
    stockUntracked: sharedStock === undefined && !ownStock,
    variants: variations.length
      ? variations.map((v) => ({ externalId: String(v.id), options: Object.fromEntries(names.map((n) => [optionName(n), valueOf(v, n)])) }))
      : [{ externalId: "0", options: {} }],
  };
}

const variationsOf = (c: Creds, p: any) => (p.type === "variable" ? call<any[]>(c, "get", `/products/${p.id}/variations?per_page=100`) : Promise.resolve([]));
const weightUnit = (c: Creds) => call<any>(c, "get", "/settings/products/woocommerce_weight_unit").then((r) => String(r.value || "kg")).catch(() => "kg");

export const wooAdapter: StoreAdapter = {
  platform: "WOOCOMMERCE",
  connectedSellers: async () => (await prisma.wooConnection.findMany({ select: { sellerId: true } })).map((c) => c.sellerId),
  isConnected: async (sellerId) => !!(await getWooConnection(sellerId)),

  async fetchProducts(sellerId) {
    const c = await creds(sellerId);
    const unit = await weightUnit(c);
    const out: ExternalProduct[] = [];
    for (let page = 1; out.length < 500; page++) {
      const list = await call<any[]>(c, "get", `/products?status=publish&per_page=50&page=${page}`);
      for (const p of list) if (p.type === "simple" || p.type === "variable") out.push(wooToExternal(p, await variationsOf(c, p), unit));
      if (list.length < 50) break;
    }
    return out.slice(0, 500);
  },

  async fetchProduct(sellerId, externalId) {
    if (!/^\d+$/.test(externalId)) return null;
    const c = await creds(sellerId);
    const p = await call<any>(c, "get", `/products/${externalId}`);
    // A variation webhook points at its parent.
    const product = p.type === "variation" && p.parent_id ? await call<any>(c, "get", `/products/${Number(p.parent_id)}`) : p;
    return wooToExternal(product, await variationsOf(c, product), await weightUnit(c));
  },

  async createOrder(sellerId, order) {
    const c = await creds(sellerId);
    const marker = `Cikka ${order.orderNumber}`;
    const found = await call<any[]>(c, "get", `/orders?search=${encodeURIComponent(order.orderNumber)}&per_page=5`);
    const existing = found.find((o) => o.billing?.company === marker);
    if (existing) return String(existing.id);
    const [first_name, ...rest] = order.customerName.split(/\s+/);
    const address = { first_name, last_name: rest.join(" "), company: marker, address_1: order.address, city: order.city, postcode: order.pincode, country: "IN" };
    const created = await call<any>(c, "post", "/orders", {
      status: "processing",
      set_paid: true,
      payment_method_title: "Paid on Cikka Mall",
      billing: { ...address, phone: order.phone },
      shipping: address,
      customer_note: `Cikka Mall order ${order.orderNumber}. Paid on Cikka - do not collect payment.`,
      line_items: order.lines.map((l) => ({
        product_id: Number(l.productExternalId),
        ...(l.variantExternalId !== "0" ? { variation_id: Number(l.variantExternalId) } : {}),
        quantity: l.quantity,
        total: (l.unitPrice * l.quantity).toFixed(2),
      })),
    });
    return String(created.id);
  },

  async cancelOrder(sellerId, externalOrderId) {
    await call(await creds(sellerId), "put", `/orders/${Number(externalOrderId)}`, { status: "cancelled" });
  },
};
registerStoreAdapter(wooAdapter);
