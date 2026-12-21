/**
 * Bulk product import (seller dashboard "Import CSV").
 *
 * Pipeline:  parseCsv -> detectFormat -> normalizeRows -> validate/plan -> commit
 *
 * Everything up to `planRows` is pure (no DB). `validateBulk` only READS the DB (existing SKUs) and
 * `commitRows` is the only place that writes. Rows reuse the Add Product rules:
 *   - field whitelist / weight / return-policy checks  -> pickSellerProductFields (productListing.service)
 *   - live-SKU re-review                                -> needsReReview (productListing.service)
 *   - price/MRP sanity, pending-price flow, brand override, status path -> mirrored from
 *     products.controller createProduct / updateProduct (kept in sync by hand; see comments).
 *
 * Cikka template columns (canonical keys used internally by every format):
 *   sku*, name*, brand, category*, description, mrp, price*, gst_slab, stock_qty, low_stock_threshold,
 *   weight_grams*, length_cm, width_cm, height_cm, return_policy*, dispatch_days (same|1-2|3-5),
 *   image_urls (pipe separated http(s) URLs), status (DRAFT|INACTIVE|SUBMIT)       (* = required)
 */
import { isIP } from "net";
import { RETURN_POLICIES, isReturnPolicy, needsReReview, pickSellerProductFields } from "./productListing.service";
import { deriveVariants, sanitizeVariants, type RawVariant, type VariantInput } from "./productVariantsImport";

// ── Limits ───────────────────────────────────────────────────────────────────
export const BULK_MAX_BYTES = 2 * 1024 * 1024;
export const BULK_MAX_ROWS = 500;
const MAX_IMAGES = 8;
const COMMIT_BATCH = 50;

export const BULK_COLUMNS = [
  "sku", "name", "brand", "category", "description", "mrp", "price", "gst_slab", "stock_qty",
  "low_stock_threshold", "weight_grams", "length_cm", "width_cm", "height_cm", "return_policy",
  "dispatch_days", "image_urls", "status",
] as const;
type Col = (typeof BULK_COLUMNS)[number];

/** Same options as the Add Product form's category dropdown (the backend itself does not constrain it). */
export const ALLOWED_CATEGORIES = ["Beauty", "Fashion", "Electronics", "Lifestyle", "Home"] as const;
const CATEGORY_ALIASES: Record<string, string> = {
  "beauty & cosmetics": "Beauty", cosmetics: "Beauty", "health & beauty": "Beauty", "health and beauty": "Beauty", skincare: "Beauty",
  "fashion & apparel": "Fashion", apparel: "Fashion", "apparel & accessories": "Fashion", clothing: "Fashion", accessories: "Fashion", footwear: "Fashion", clothes: "Fashion",
  "home & living": "Home", "home & garden": "Home", "home and living": "Home", furniture: "Home", "home decor": "Home", kitchen: "Home",
  "electronics & gadgets": "Electronics", gadgets: "Electronics",
};
export const GST_SLABS = [0, 5, 12, 18, 28];
const DISPATCH = ["same", "1-2", "3-5"];

export const TEMPLATE_CSV =
  BULK_COLUMNS.join(",") + "\r\n" +
  "TSHIRT-BLK-M,Classic Black Tee (M),Aura Vogue,Fashion,\"100% cotton, regular fit\",999,799,12,50,5,250,30,25,2,7_DAY_RETURN,1-2,https://example.com/img/tee-1.jpg|https://example.com/img/tee-2.jpg,DRAFT\r\n" +
  "EARBUDS-X1,Wireless Earbuds X1,Aura Vogue,Electronics,Bluetooth 5.3 earbuds,2499,1999,18,20,5,120,10,8,4,15_DAY_RETURN,same,https://example.com/img/earbuds.jpg,INACTIVE\r\n";

// ── Errors ───────────────────────────────────────────────────────────────────
export class BulkImportError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

// ── CSV parsing ──────────────────────────────────────────────────────────────
/** RFC-4180-ish parser: BOM, CRLF/LF/CR, quoted fields with commas/newlines/"" escapes. */
export function parseCsv(text: string): string[][] {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
      } else field += c;
    } else if (c === '"' && field === "") inQuotes = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); field = "";
      rows.push(row); row = [];
    } else field += c;
  }
  if (inQuotes) throw new BulkImportError(400, "The CSV has an unclosed quote");
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

export function normHeader(h: string): string {
  return h.replace(/^\uFEFF/, "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

export interface RawRecord { rowNumber: number; cells: Record<string, string> }

/** Header-keyed records. rowNumber = the record's position in the file, header = row 1. */
export function csvToRecords(text: string): { headers: string[]; records: RawRecord[] } {
  const all = parseCsv(text);
  if (all.length === 0) throw new BulkImportError(400, "The file is empty");
  const headers = all[0].map(normHeader);
  const records: RawRecord[] = [];
  all.slice(1).forEach((r, i) => {
    const cells: Record<string, string> = {};
    headers.forEach((h, idx) => { if (h && cells[h] === undefined) cells[h] = (r[idx] ?? "").trim(); });
    records.push({ rowNumber: i + 2, cells });
  });
  if (records.length === 0) throw new BulkImportError(400, "The file has a header but no product rows");
  if (records.length > BULK_MAX_ROWS) throw new BulkImportError(400, `Too many rows (${records.length}). Maximum is ${BULK_MAX_ROWS} per file`);
  return { headers, records };
}

// ── Format detection + normalisation ─────────────────────────────────────────
export type BulkFormat = "cikka" | "shopify" | "woocommerce" | "shopify-api";

export function detectFormat(headers: string[]): BulkFormat {
  const h = new Set(headers);
  if (h.has("handle") && (h.has("variant_sku") || h.has("variant_price") || h.has("title"))) return "shopify";
  if (h.has("regular_price") || (h.has("sale_price") && h.has("name")) || (h.has("categories") && h.has("images") && h.has("name"))) return "woocommerce";
  return "cikka";
}

export interface NormalizedRow { rowNumber: number; fields: Partial<Record<Col, string>>; warnings: string[]; variants?: VariantInput[] }

export function stripHtml(html: string): string {
  return (html || "")
    .replace(/<\s*(br|\/p|\/div|\/li|\/h[1-6])\s*\/?>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"').replace(/&#0?39;/gi, "'")
    .replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
}

const firstCategory = (v: string) => (v || "").split(",")[0].split(">")[0].trim();
const DEFAULTS_WARNING = "GST slab defaulted to 18% and return policy to 7_DAY_RETURN (not in this export) - review before approval";

/** Option names ("Size", "Color"...) of a Shopify CSV row. */
const shopifyOptionNames = (c: Record<string, string>) => [c.option1_name, c.option2_name, c.option3_name].map((x) => x || "");
const shopifyRawVariant = (c: Record<string, string>): RawVariant => ({
  options: [c.option1_value, c.option2_value, c.option3_value].map((x) => x || ""),
  price: Number((c.variant_price || "").replace(/,/g, "")),
  compareAt: c.variant_compare_at_price ? Number(c.variant_compare_at_price.replace(/,/g, "")) : undefined,
  qty: Number(c.variant_inventory_qty || 0),
});

function normalizeShopify(records: RawRecord[]): NormalizedRow[] {
  const out: NormalizedRow[] = [];
  type Entry = { row: NormalizedRow; images: string[]; options: string[]; raws: RawVariant[] };
  const byHandle = new Map<string, Entry>();
  let lastHandle = "";
  for (const r of records) {
    const c = r.cells;
    const handle = c.handle || lastHandle;
    lastHandle = handle;
    const existing = handle ? byHandle.get(handle) : undefined;
    if (existing) {
      const isVariant = !!(c.variant_sku || c.variant_price);
      if (isVariant) existing.raws.push(shopifyRawVariant(c));
      if (c.image_src && !existing.images.includes(c.image_src)) existing.images.push(c.image_src);
      continue;
    }
    const grams = Number(c.variant_grams);
    const warnings: string[] = [DEFAULTS_WARNING];
    const sku = c.variant_sku || (handle ? handle.toUpperCase() : "");
    if (!c.variant_sku && sku) warnings.push("No Variant SKU - used the product handle as SKU");
    const price = c.variant_price;
    let mrp = c.variant_compare_at_price;
    if (mrp && Number(mrp) < Number(price)) { warnings.push("Compare-at price is below the price - MRP ignored"); mrp = ""; }
    const row: NormalizedRow = {
      rowNumber: r.rowNumber,
      warnings,
      fields: {
        sku, name: c.title, brand: c.vendor,
        category: c.type || firstCategory(c.product_category),
        description: stripHtml(c.body_html), mrp, price,
        stock_qty: c.variant_inventory_qty,
        weight_grams: Number.isFinite(grams) && grams > 0 ? String(grams) : "",
        return_policy: "7_DAY_RETURN", gst_slab: "18",
        image_urls: c.image_src, status: "DRAFT",
      },
    };
    const entry: Entry = { row, images: c.image_src ? [c.image_src] : [], options: shopifyOptionNames(c), raws: c.variant_price ? [shopifyRawVariant(c)] : [] };
    if (handle) byHandle.set(handle, entry);
    out.push(row);
    (row as any)._entry = entry;
  }
  for (const row of out) {
    const e = (row as any)._entry as Entry | undefined;
    delete (row as any)._entry;
    if (!e) continue;
    row.fields.image_urls = e.images.join("|");
    applyDerivedVariants(row, e.options, e.raws);
  }
  return out;
}

/** Shared by every importer: variants -> rows, base price (lowest), total stock, warnings. */
export function applyDerivedVariants(row: NormalizedRow, optionNames: string[], raws: RawVariant[]) {
  if (raws.length <= 1) return;
  const d = deriveVariants(optionNames, raws);
  if (d.basePrice !== undefined) {
    row.fields.price = String(d.basePrice);
    if (d.baseMrp !== undefined) row.fields.mrp = String(d.baseMrp); else if (row.fields.mrp && Number(row.fields.mrp) < d.basePrice) row.fields.mrp = "";
    row.fields.stock_qty = String(d.totalQty);
  }
  if (d.variants.length > 0) row.variants = d.variants;
  row.warnings.push(...d.warnings);
}

const wooOptionNames = (c: Record<string, string>) => [c.attribute_1_name, c.attribute_2_name, c.attribute_3_name].map((x) => x || "");
const wooRawVariant = (c: Record<string, string>, parentName = ""): RawVariant => {
  const regular = Number((c.regular_price || "").replace(/,/g, ""));
  const sale = c.sale_price ? Number(c.sale_price.replace(/,/g, "")) : NaN;
  const price = Number.isFinite(sale) && sale > 0 ? sale : regular;
  let options = [c.attribute_1_value_s, c.attribute_2_value_s, c.attribute_3_value_s].map((x) => x || "");
  if (!options.some(Boolean) && parentName && c.name && c.name.startsWith(parentName)) {
    // export without attribute columns: variation names look like "<Product> - <choice>"
    options = [c.name.slice(parentName.length).replace(/^\s*[-–:]\s*/, "").trim(), "", ""];
  }
  return {
    options,
    price, compareAt: Number.isFinite(regular) && regular > price ? regular : undefined,
    qty: Number(c.stock || 0),
  };
};

function normalizeWoo(records: RawRecord[]): NormalizedRow[] {
  const isVariation = (c: Record<string, string>) => /variation/i.test(c.type || "");
  const out: NormalizedRow[] = [];
  type Entry = { row: NormalizedRow; options: string[]; raws: RawVariant[] };
  const index = new Map<string, Entry>();
  const toRow = (r: RawRecord): NormalizedRow => {
    const c = r.cells;
    const kg = Number(c.weight_kg);
    const regular = c.regular_price, sale = c.sale_price;
    const kgGrams = Number.isFinite(kg) && kg > 0 ? String(Math.round(kg * 1000)) : "";
    return {
      rowNumber: r.rowNumber,
      warnings: [DEFAULTS_WARNING],
      fields: {
        sku: c.sku, name: c.name, category: firstCategory(c.categories),
        description: stripHtml(c.description || c.short_description),
        mrp: regular, price: sale || regular,
        stock_qty: c.stock, weight_grams: kgGrams,
        length_cm: c.length_cm, width_cm: c.width_cm, height_cm: c.height_cm,
        return_policy: "7_DAY_RETURN", gst_slab: "18",
        image_urls: (c.images || "").split(",").map((s) => s.trim()).filter(Boolean).join("|"),
        status: "DRAFT",
      },
    };
  };
  for (const r of records) {
    if (isVariation(r.cells)) continue;
    const row = toRow(r);
    const entry: Entry = { row, options: wooOptionNames(r.cells), raws: [] };
    out.push(row);
    if (r.cells.sku) index.set(r.cells.sku, entry);
    if (r.cells.id) index.set("id:" + r.cells.id, entry);
  }
  for (const r of records) {
    if (!isVariation(r.cells)) continue;
    const entry = index.get(r.cells.parent);
    if (!entry) { out.push(toRow(r)); continue; } // orphan variation: import as its own product
    entry.raws.push(wooRawVariant(r.cells, entry.row.fields.name || ""));
    const v = toRow(r).fields;
    if (!entry.row.fields.weight_grams && v.weight_grams) entry.row.fields.weight_grams = v.weight_grams;
  }
  for (const e of new Set(index.values())) {
    if (e.raws.length === 1) {
      // a single variation: use its price as the product price (and its stock) when the parent had none
      const only = e.raws[0];
      if (!e.row.fields.price && Number.isFinite(only.price) && only.price > 0) e.row.fields.price = String(only.price);
    } else applyDerivedVariants(e.row, e.options.some(Boolean) ? e.options : ["Variant"], e.raws);
  }
  return out.sort((a, b) => a.rowNumber - b.rowNumber);
}

export function normalizeRows(format: BulkFormat, records: RawRecord[]): NormalizedRow[] {
  if (format === "shopify") return normalizeShopify(records);
  if (format === "woocommerce") return normalizeWoo(records);
  return records.map((r) => {
    const fields: Partial<Record<Col, string>> = {};
    for (const k of BULK_COLUMNS) if (r.cells[k] !== undefined) fields[k] = r.cells[k];
    return { rowNumber: r.rowNumber, fields, warnings: [] };
  });
}

// ── Field validation (pure) ──────────────────────────────────────────────────
export interface RowIssue { column: string; message: string }

/** Public http(s) URLs only; no credentials, no non-standard ports, no private / loopback / link-local hosts. */
export function checkImageUrl(raw: string): string | null {
  if (raw.length > 2000) return "URL is too long";
  let u: URL;
  try { u = new URL(raw); } catch { return "not a valid URL"; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "must start with http:// or https://";
  if (u.username || u.password) return "URL must not contain credentials";
  if (u.port && u.port !== "80" && u.port !== "443") return "non-standard ports are not allowed";
  const host = u.hostname.toLowerCase();
  if (host.startsWith("[") || isIP(host) === 6) return "IP-address hosts are not allowed";
  if (isIP(host) === 4) {
    const [a, b] = host.split(".").map(Number);
    const bad = a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19)) || (a === 192 && b === 0);
    return bad ? "private or internal addresses are not allowed" : "IP-address hosts are not allowed";
  }
  if (!host.includes(".") || /(^|\.)(localhost|local|internal|lan|home|corp|intranet)$/.test(host)) return "private or internal hosts are not allowed";
  return null;
}

function parseNumber(s: string): number {
  const t = s.replace(/^(₹|rs\.?|inr|\$)\s*/i, "").replace(/,/g, "").trim();
  return /^\d+(\.\d+)?$/.test(t) ? Number(t) : NaN;
}

export interface ParsedRow {
  sku: string; name: string; brandName?: string; category: string; description?: string;
  mrp?: number; price: number; gstSlab?: number; stockQty?: number; lowStockThreshold?: number;
  weightGrams: number; dimLengthCm?: number; dimWidthCm?: number; dimHeightCm?: number;
  returnPolicy: string; dispatchDays?: string; imageUrls?: string[]; requestedStatus: "DRAFT" | "INACTIVE" | "SUBMIT";
  variants?: VariantInput[];
}

export function parseRowFields(f: Partial<Record<Col, string>>): { value?: ParsedRow; errors: RowIssue[]; warnings: string[] } {
  const errors: RowIssue[] = [];
  const warnings: string[] = [];
  const err = (column: string, message: string) => errors.push({ column, message });
  const get = (k: Col) => (f[k] ?? "").trim();

  const sku = get("sku").toUpperCase();
  if (!sku) err("sku", "SKU is required");
  else if (sku.length > 64 || /[\u0000-\u001f]/.test(sku)) err("sku", "SKU must be 1-64 characters");

  const name = get("name");
  if (!name) err("name", "Name is required");
  else if (name.length > 200) err("name", "Name must be 200 characters or fewer");

  const catRaw = get("category");
  let category = "";
  if (!catRaw) err("category", "Category is required");
  else {
    const hit = ALLOWED_CATEGORIES.find((c) => c.toLowerCase() === catRaw.toLowerCase()) ?? CATEGORY_ALIASES[catRaw.toLowerCase()];
    if (hit) category = hit; else err("category", `Category must be one of: ${ALLOWED_CATEGORIES.join(", ")}`);
  }

  const brand = get("brand");
  if (brand.length > 100) err("brand", "Brand must be 100 characters or fewer");
  const description = get("description");
  if (description.length > 5000) err("description", "Description must be 5000 characters or fewer");

  let price = NaN;
  if (!get("price")) err("price", "Price is required");
  else {
    price = parseNumber(get("price"));
    if (!(price > 0)) err("price", "Price must be a positive number");
    else if (price >= 100_000_000) err("price", "Price is too large");
  }
  let mrp: number | undefined;
  if (get("mrp")) {
    mrp = parseNumber(get("mrp"));
    if (!(mrp > 0)) { err("mrp", "MRP must be a positive number"); mrp = undefined; }
    else if (mrp >= 100_000_000) { err("mrp", "MRP is too large"); mrp = undefined; }
  }
  if (mrp !== undefined && price > 0 && price > mrp) err("price", "Selling price cannot exceed MRP");

  let gstSlab: number | undefined;
  if (get("gst_slab")) {
    gstSlab = parseNumber(get("gst_slab"));
    if (!GST_SLABS.includes(gstSlab)) { err("gst_slab", `GST slab must be one of ${GST_SLABS.join(", ")}`); gstSlab = undefined; }
  }

  const intField = (col: Col): number | undefined => {
    if (!get(col)) return undefined;
    const n = parseNumber(get(col));
    if (!Number.isInteger(n) || n > 10_000_000) { err(col, `${col} must be a whole number (0 or more)`); return undefined; }
    return n;
  };
  const stockQty = intField("stock_qty");
  const lowStockThreshold = intField("low_stock_threshold");

  let weightGrams = NaN;
  if (!get("weight_grams")) err("weight_grams", "Weight is required (actual product weight in grams)");
  else {
    weightGrams = parseNumber(get("weight_grams"));
    if (!(weightGrams > 0) || weightGrams > 100_000) err("weight_grams", "Weight must be between 1 and 100000 grams");
  }
  const dim = (col: Col): number | undefined => {
    if (!get(col)) return undefined;
    const n = parseNumber(get(col));
    if (!(n > 0) || n >= 100_000) { err(col, `${col} must be a positive number`); return undefined; }
    return Math.round(n * 10) / 10;
  };
  const dimLengthCm = dim("length_cm"), dimWidthCm = dim("width_cm"), dimHeightCm = dim("height_cm");

  const rp = get("return_policy").toUpperCase();
  if (!rp) err("return_policy", "Return policy is required");
  else if (!isReturnPolicy(rp)) err("return_policy", `Return policy must be one of: ${Object.keys(RETURN_POLICIES).join(", ")}`);

  let dispatchDays: string | undefined;
  if (get("dispatch_days")) {
    dispatchDays = get("dispatch_days").toLowerCase();
    if (!DISPATCH.includes(dispatchDays)) { err("dispatch_days", `dispatch_days must be one of: ${DISPATCH.join(", ")}`); dispatchDays = undefined; }
  }

  let imageUrls: string[] | undefined;
  if (get("image_urls")) {
    const urls = get("image_urls").split("|").map((s) => s.trim()).filter(Boolean);
    if (urls.length > MAX_IMAGES) err("image_urls", `At most ${MAX_IMAGES} images per product`);
    for (const u of urls.slice(0, MAX_IMAGES)) {
      const bad = checkImageUrl(u);
      if (bad) err("image_urls", `Invalid image URL (${bad}): ${u.slice(0, 80)}`);
    }
    imageUrls = [...new Set(urls)].slice(0, MAX_IMAGES);
  }

  // Sellers can never set ACTIVE. SUBMIT = what the form's submit button does (-> PENDING_APPROVAL).
  const st = (get("status") || "DRAFT").toUpperCase();
  let requestedStatus: ParsedRow["requestedStatus"] = "DRAFT";
  if (st === "DRAFT" || st === "INACTIVE") requestedStatus = st;
  else if (st === "SUBMIT" || st === "PENDING_APPROVAL") requestedStatus = "SUBMIT";
  else err("status", `Status must be DRAFT or INACTIVE (got "${get("status")}"). Products go live only after admin approval`);

  if (errors.length) return { errors, warnings };
  return {
    errors, warnings,
    value: {
      sku, name, brandName: brand || undefined, category, description: description || undefined,
      mrp: mrp === undefined ? undefined : Math.round(mrp * 100) / 100, price: Math.round(price * 100) / 100,
      gstSlab, stockQty, lowStockThreshold, weightGrams: Math.round(weightGrams),
      dimLengthCm, dimWidthCm, dimHeightCm, returnPolicy: rp, dispatchDays, imageUrls, requestedStatus,
    },
  };
}

// ── Planning (create vs update) ──────────────────────────────────────────────
export interface ExistingProduct {
  id: string; sellerId: string; sku: string; status: string;
  price: any; mrp: any; pendingPrice: any;
  [k: string]: any;
}
export interface PlanContext { sellerId: string; brandName?: string | null }

export interface RowPlan {
  kind: "create" | "update";
  id?: string;
  data: Record<string, any>;
  /** Variant choices to create / sync after the product row (update path). */
  variants?: VariantInput[];
  priceRequest?: { name: string; sku: string; currentPrice: number; pendingPrice: number; pendingMrp?: number };
}
export interface RowResult {
  row: number; sku: string; action: "create" | "update" | "error";
  errors: RowIssue[]; warnings: string[]; data: Record<string, any>; plan?: RowPlan;
}

const LIVE = ["ACTIVE", "INACTIVE", "OUT_OF_STOCK"];
const num = (v: any) => (v === null || v === undefined ? undefined : Number(v));

/** Mirrors updateProduct's seller status rules. */
export function resolveUpdateStatus(existingStatus: string, requested: ParsedRow["requestedStatus"], materialChange: boolean) {
  const out: { status: string; clearRejection?: boolean } = { status: existingStatus };
  if (LIVE.includes(existingStatus)) {
    if (materialChange) return { status: "PENDING_APPROVAL", clearRejection: true };
    if (requested === "INACTIVE" && existingStatus === "ACTIVE") out.status = "INACTIVE";
    return out;
  }
  if (requested === "SUBMIT") return { status: "PENDING_APPROVAL", clearRejection: true };
  // DRAFT / INACTIVE on a non-live SKU: stays a draft (or stays in review if already there)
  out.status = existingStatus === "PENDING_APPROVAL" ? "PENDING_APPROVAL" : "DRAFT";
  return out;
}

export function planRow(v: ParsedRow, existing: ExistingProduct | undefined, ctx: PlanContext): { plan?: RowPlan; errors: RowIssue[]; warnings: string[] } {
  const errors: RowIssue[] = [];
  const warnings: string[] = [];
  // Existing brand-lock: onboarded business name always wins (createProduct / updateProduct).
  const brandName = ctx.brandName || v.brandName || undefined;

  if (!existing) {
    const body: Record<string, any> = {
      sku: v.sku, name: v.name, brandName, category: v.category, description: v.description,
      // The form sends mrp = price when MRP is left blank.
      mrp: v.mrp ?? v.price, price: v.price, gstSlab: v.gstSlab ?? 18, stockQty: v.stockQty ?? 0,
      lowStockThreshold: v.lowStockThreshold ?? 5, weightGrams: v.weightGrams,
      dimLengthCm: v.dimLengthCm, dimWidthCm: v.dimWidthCm, dimHeightCm: v.dimHeightCm,
      dispatchDays: v.dispatchDays ?? "same", imageUrls: v.imageUrls?.length ? v.imageUrls : undefined,
      returnPolicy: v.returnPolicy,
    };
    for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];
    let data: Record<string, any>;
    try { data = pickSellerProductFields(body); } catch (e: any) { return { errors: [{ column: "row", message: e?.message || "Invalid product details" }], warnings }; }
    // Same as createProduct: a seller either keeps a draft or submits for review. Never ACTIVE.
    data.status = v.requestedStatus === "SUBMIT" ? "PENDING_APPROVAL" : "DRAFT";
    if (v.requestedStatus === "INACTIVE") warnings.push("New products cannot start INACTIVE - saved as DRAFT");
    if (v.variants?.length) data.variants = { create: v.variants.map((x) => ({ typeName: x.typeName, value: x.value, stockQty: x.stockQty, ...(x.price !== undefined ? { price: x.price } : {}) })) };
    return { plan: { kind: "create", data }, errors, warnings };
  }

  if (existing.sellerId !== ctx.sellerId) {
    return { errors: [{ column: "sku", message: "This SKU already belongs to another seller" }], warnings };
  }

  const body: Record<string, any> = {
    name: v.name, brandName, category: v.category, description: v.description, mrp: v.mrp, price: v.price,
    gstSlab: v.gstSlab, stockQty: v.stockQty, lowStockThreshold: v.lowStockThreshold, weightGrams: v.weightGrams,
    dimLengthCm: v.dimLengthCm, dimWidthCm: v.dimWidthCm, dimHeightCm: v.dimHeightCm, dispatchDays: v.dispatchDays,
    imageUrls: v.imageUrls?.length ? v.imageUrls : undefined, returnPolicy: v.returnPolicy,
  };
  for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];
  let updateData: Record<string, any>;
  try { updateData = pickSellerProductFields(body); } catch (e: any) { return { errors: [{ column: "row", message: e?.message || "Invalid product details" }], warnings }; }

  const effMrp = updateData.mrp !== undefined ? updateData.mrp : num(existing.mrp);
  const effPrice = updateData.price !== undefined ? updateData.price : Number(existing.price);
  if (effMrp !== undefined && effPrice > effMrp) return { errors: [{ column: "price", message: "Selling price cannot exceed MRP" }], warnings };

  const reqPrice = updateData.price !== undefined ? Number(updateData.price) : undefined;
  const reqMrp = updateData.mrp !== undefined ? Number(updateData.mrp) : undefined;
  const priceChanged = reqPrice !== undefined && Math.abs(reqPrice - Number(existing.price)) > 0.001;
  const mrpChanged = reqMrp !== undefined && (existing.mrp === null || existing.mrp === undefined || Math.abs(reqMrp - Number(existing.mrp)) > 0.001);

  if (existing.pendingPrice !== null && existing.pendingPrice !== undefined && (priceChanged || mrpChanged)) {
    return { errors: [{ column: "price", message: "A price update request is already pending approval by Admin" }], warnings };
  }

  let priceRequest: RowPlan["priceRequest"];
  if (LIVE.includes(existing.status) && (priceChanged || mrpChanged)) {
    // Live price never changes directly: record a pending request exactly like updateProduct.
    updateData.pendingPrice = reqPrice !== undefined ? reqPrice : Number(existing.price);
    if (reqMrp !== undefined) updateData.pendingMrp = reqMrp;
    updateData.priceRequestedAt = new Date();
    updateData.price = existing.price;
    if (existing.mrp !== null && existing.mrp !== undefined) updateData.mrp = existing.mrp; else delete updateData.mrp;
    priceRequest = { name: existing.name, sku: existing.sku, currentPrice: Number(existing.price), pendingPrice: Number(updateData.pendingPrice), pendingMrp: reqMrp };
    warnings.push("Price/MRP change sent for admin approval - the live price stays unchanged until approved");
  }

  const keyOf = (x: { typeName: string; value: string }) => `${String(x.typeName).toLowerCase()}\u0000${String(x.value).toLowerCase()}`;
  const oldKeys = new Set(((existing.variants as any[]) || []).map(keyOf));
  const variantsChanged = !!v.variants?.length && (v.variants.length !== oldKeys.size || v.variants.some((x) => !oldKeys.has(keyOf(x))));
  const material = needsReReview(existing, updateData) || variantsChanged;
  const st = resolveUpdateStatus(existing.status, v.requestedStatus, material);
  updateData.status = st.status;
  if (st.clearRejection) updateData.rejectionReason = null;
  if (LIVE.includes(existing.status) && material) warnings.push("Reviewed fields changed - the product goes back to PENDING_APPROVAL until re-approved");
  if (v.requestedStatus === "INACTIVE" && !LIVE.includes(existing.status)) warnings.push("INACTIVE only applies to live products - this one stays DRAFT/in review");
  delete updateData.sku;
  return { plan: { kind: "update", id: existing.id, data: updateData, variants: v.variants, priceRequest }, errors, warnings };
}

/** Pure: validate every row and decide create/update. `existingBySku` keys are UPPERCASE SKUs. */
export function planRows(rows: NormalizedRow[], existingBySku: Map<string, ExistingProduct>, ctx: PlanContext): RowResult[] {
  const seen = new Map<string, number>();
  return rows.map((r) => {
    const parsed = parseRowFields(r.fields);
    const warnings = [...r.warnings, ...parsed.warnings];
    const display = { sku: (r.fields.sku ?? "").trim().toUpperCase() };
    let errors = parsed.errors;
    let plan: RowPlan | undefined;
    if (display.sku && seen.has(display.sku)) {
      errors = [...errors, { column: "sku", message: `Duplicate SKU in this file (first used on row ${seen.get(display.sku)})` }];
    } else if (display.sku) seen.set(display.sku, r.rowNumber);
    if (errors.length === 0 && parsed.value) {
      const sv = sanitizeVariants(r.variants);
      if (sv.errors.length) errors = [...errors, ...sv.errors.map((m) => ({ column: "variants", message: m }))];
      else if (sv.variants?.length) parsed.value.variants = sv.variants;
    }
    if (errors.length === 0 && parsed.value) {
      const p = planRow(parsed.value, existingBySku.get(parsed.value.sku), ctx);
      errors = p.errors; plan = p.plan; warnings.push(...p.warnings);
    }
    const publicData = parsed.value ? { ...parsed.value } : { ...r.fields };
    return {
      row: r.rowNumber, sku: display.sku,
      action: errors.length ? "error" : plan!.kind, errors, warnings, data: publicData,
      plan: errors.length ? undefined : plan,
    };
  });
}

// ── DB-facing: validate (read-only) and commit ───────────────────────────────
export interface BulkDb {
  product: { findMany: (args: any) => Promise<any[]>; create: (args: any) => Promise<any>; update: (args: any) => Promise<any> };
  notification?: { create: (args: any) => Promise<any> };
  $transaction: <T>(fn: (tx: any) => Promise<T>) => Promise<T>;
}

export interface ValidationSummary {
  format: BulkFormat; totalRows: number; validRows: number; errorRows: number;
  createCount: number; updateCount: number; rows: RowResult[];
}

export async function validateBulk(db: Pick<BulkDb, "product">, ctx: PlanContext, csv: string): Promise<ValidationSummary> {
  if (Buffer.byteLength(csv, "utf8") > BULK_MAX_BYTES) throw new BulkImportError(413, "File is larger than 2 MB");
  const { headers, records } = csvToRecords(csv);
  const format = detectFormat(headers);
  return validateRows(db, ctx, format, normalizeRows(format, records));
}

/** Validates already-normalized rows (CSV or Shopify API) against the same rules. */
export async function validateRows(db: Pick<BulkDb, "product">, ctx: PlanContext, format: BulkFormat, rows: NormalizedRow[]): Promise<ValidationSummary> {
  const skus = [...new Set(rows.map((r) => (r.fields.sku ?? "").trim().toUpperCase()).filter(Boolean))];
  const found = skus.length ? await db.product.findMany({ where: { sku: { in: skus } }, include: { variants: true } }) : [];
  const existingBySku = new Map<string, ExistingProduct>(found.map((p: any) => [String(p.sku).toUpperCase(), p]));
  const results = planRows(rows, existingBySku, ctx);
  const errorRows = results.filter((r) => r.action === "error").length;
  return {
    format, totalRows: results.length, validRows: results.length - errorRows, errorRows,
    createCount: results.filter((r) => r.action === "create").length,
    updateCount: results.filter((r) => r.action === "update").length,
    rows: results,
  };
}

export interface CommitRowResult { row: number; sku: string; result: "created" | "updated" | "skipped" | "failed"; id?: string; message?: string; warnings: string[] }
export interface CommitSummary { created: number; updated: number; skipped: number; failed: number; rows: CommitRowResult[] }

/** Upserts the given choices; choices the file no longer lists are set to stock 0 (never deleted, orders may point at them). */
async function syncVariants(tx: any, productId: string, variants: VariantInput[]) {
  const existing: any[] = await tx.productVariant.findMany({ where: { productId } });
  const keyOf = (x: { typeName: string; value: string }) => `${String(x.typeName).toLowerCase()}\u0000${String(x.value).toLowerCase()}`;
  const byKey = new Map(existing.map((e) => [keyOf(e), e]));
  const keep = new Set<string>();
  for (const v of variants) {
    keep.add(keyOf(v));
    const cur = byKey.get(keyOf(v));
    if (cur) await tx.productVariant.update({ where: { id: cur.id }, data: { stockQty: v.stockQty, price: v.price ?? null } });
    else await tx.productVariant.create({ data: { productId, typeName: v.typeName, value: v.value, stockQty: v.stockQty, ...(v.price !== undefined ? { price: v.price } : {}) } });
  }
  for (const e of existing) if (!keep.has(keyOf(e)) && Number(e.stockQty) !== 0) await tx.productVariant.update({ where: { id: e.id }, data: { stockQty: 0 } });
}

export async function commitRows(db: BulkDb, sellerId: string, rows: RowResult[]): Promise<CommitSummary> {
  const out: CommitRowResult[] = [];
  const todo: RowResult[] = [];
  for (const r of rows) {
    if (r.action === "error" || !r.plan) out.push({ row: r.row, sku: r.sku, result: "skipped", message: r.errors.map((e) => e.message).join("; "), warnings: r.warnings });
    else todo.push(r);
  }
  const apply = async (tx: any, r: RowResult): Promise<CommitRowResult> => {
    const plan = r.plan!;
    if (plan.kind === "create") {
      const p = await tx.product.create({ data: { sellerId, ...plan.data } });
      return { row: r.row, sku: r.sku, result: "created", id: p?.id, warnings: r.warnings };
    }
    const p = await tx.product.update({ where: { id: plan.id }, data: plan.data });
    if (plan.variants?.length) await syncVariants(tx, plan.id!, plan.variants);
    return { row: r.row, sku: r.sku, result: "updated", id: p?.id ?? plan.id, warnings: r.warnings };
  };
  const notify = async (r: RowResult) => {
    const pr = r.plan?.priceRequest;
    if (!pr || !db.notification) return;
    await db.notification.create({
      data: {
        sellerId, type: "PRODUCT" as any, title: `Price Change Requested: ${pr.name}`,
        body: `Your request to update price from ₹${pr.currentPrice.toFixed(2)} to ₹${pr.pendingPrice.toFixed(2)} was sent to Admin. Your product keeps its current price until approved.`,
        metadata: { sku: pr.sku, currentPrice: pr.currentPrice, pendingPrice: pr.pendingPrice, pendingMrp: pr.pendingMrp, status: "PRICE_PENDING_APPROVAL" },
      },
    }).catch(() => {});
  };
  for (let i = 0; i < todo.length; i += COMMIT_BATCH) {
    const batch = todo.slice(i, i + COMMIT_BATCH);
    try {
      const res = await db.$transaction(async (tx) => {
        const acc: CommitRowResult[] = [];
        for (const r of batch) acc.push(await apply(tx, r));
        return acc;
      });
      out.push(...res);
      for (const r of batch) await notify(r);
    } catch {
      // One bad row (e.g. a SKU taken meanwhile) must not sink the batch: redo row by row.
      for (const r of batch) {
        try {
          out.push(await db.$transaction((tx) => apply(tx, r)));
          await notify(r);
        } catch (e: any) {
          const dup = e?.code === "P2002";
          out.push({ row: r.row, sku: r.sku, result: "failed", message: dup ? "SKU already exists" : "Could not save this row", warnings: r.warnings });
        }
      }
    }
  }
  out.sort((a, b) => a.row - b.row);
  const count = (k: CommitRowResult["result"]) => out.filter((x) => x.result === k).length;
  return { created: count("created"), updated: count("updated"), skipped: count("skipped"), failed: count("failed"), rows: out };
}

/** Strip the internal plan before sending rows to the client. */
export function publicRow(r: RowResult) {
  const { plan: _plan, ...rest } = r;
  return rest;
}
