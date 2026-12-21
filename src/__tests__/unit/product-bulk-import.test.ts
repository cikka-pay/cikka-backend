import { describe, expect, it, vi } from "vitest";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import {
  BULK_COLUMNS, BulkImportError, TEMPLATE_CSV, checkImageUrl, commitRows, csvToRecords, detectFormat,
  normalizeRows, parseCsv, planRows, resolveUpdateStatus, validateBulk, stripHtml,
} from "../../services/productBulkImport.service";

// Sample CSVs are kept outside the repo. Point BULK_IMPORT_FIXTURES at them to run the file-based tests;
// without them those tests are skipped.
const dir = process.env.BULK_IMPORT_FIXTURES || "D:/bulk-import-test-files";
const haveFixtures = existsSync(join(dir, "cikka-template.csv"));
const file = (n: string) => readFileSync(join(dir, n), "utf8");
const HEAD = BULK_COLUMNS.join(",");
const SELLER = "seller-1";

const fakeDb = (existing: any[] = []) => {
  const created: any[] = [];
  const updated: any[] = [];
  const tx: any = {
    product: {
      create: vi.fn(async ({ data }: any) => { created.push(data); return { id: `new-${created.length}` }; }),
      update: vi.fn(async ({ where, data }: any) => { updated.push({ id: where.id, data }); return { id: where.id }; }),
    },
  };
  return {
    created, updated, tx,
    product: {
      ...tx.product,
      findMany: vi.fn(async ({ where }: any) => existing.filter((p) => where.sku.in.includes(String(p.sku).toUpperCase()))),
    },
    notification: { create: vi.fn(async () => ({})) },
    $transaction: async (fn: any) => fn(tx),
  } as any;
};
const validate = (csv: string, existing: any[] = []) => validateBulk(fakeDb(existing), { sellerId: SELLER, brandName: null }, csv);
const row = (o: Record<string, string>) => {
  const base: Record<string, string> = {
    sku: "A1", name: "Thing", brand: "B", category: "Fashion", description: "", mrp: "1000", price: "800", gst_slab: "12",
    stock_qty: "5", low_stock_threshold: "", weight_grams: "200", length_cm: "", width_cm: "", height_cm: "",
    return_policy: "7_DAY_RETURN", dispatch_days: "", image_urls: "", status: "DRAFT", ...o,
  };
  return BULK_COLUMNS.map((c) => `"${base[c].replace(/"/g, '""')}"`).join(",");
};

describe("parseCsv", () => {
  it("handles quotes, commas, embedded newlines, escaped quotes, CRLF and BOM", () => {
    const rows = parseCsv('\uFEFFa,b,c\r\n1,"x, y","line1\nline2"\r\n"he said ""hi""",,3\r\n');
    expect(rows).toEqual([["a", "b", "c"], ["1", "x, y", "line1\nline2"], ['he said "hi"', "", "3"]]);
  });
  it("rejects an unclosed quote and enforces caps", () => {
    expect(() => parseCsv('a,b\n"oops,1')).toThrow(BulkImportError);
    const many = HEAD + "\n" + Array.from({ length: 501 }, (_, i) => row({ sku: `S${i}` })).join("\n");
    expect(() => csvToRecords(many)).toThrow(/Too many rows/);
    expect(() => csvToRecords(HEAD)).toThrow(/no product rows/);
  });
});

describe("format detection + mapping", () => {
  it.skipIf(!haveFixtures)("detects the three formats", () => {
    expect(detectFormat(csvToRecords(file("cikka-template.csv")).headers)).toBe("cikka");
    expect(detectFormat(csvToRecords(file("shopify-export-sample.csv")).headers)).toBe("shopify");
    expect(detectFormat(csvToRecords(file("woocommerce-export-sample.csv")).headers)).toBe("woocommerce");
  });
  it.skipIf(!haveFixtures)("maps Shopify columns and collapses variant/image rows", () => {
    const { records } = csvToRecords(file("shopify-export-sample.csv"));
    const rows = normalizeRows("shopify", records);
    expect(rows).toHaveLength(6);
    const shirt = rows[0];
    expect(shirt.fields).toMatchObject({ sku: "SHOP-LINEN-M", name: "Linen Summer Shirt", brand: "Aura Vogue", price: "1899", mrp: "2499", stock_qty: "75", weight_grams: "320", status: "DRAFT" });
    expect(shirt.fields.description).toBe("Breathable linen shirt.");
    expect(shirt.fields.image_urls).toContain("|");
    expect(shirt.variants).toEqual([
      { typeName: "Size", value: "M", stockQty: 40 },
      { typeName: "Size", value: "L", stockQty: 35 },
    ]);
    expect(shirt.warnings.join(" ")).not.toContain("skipped");
  });
  it.skipIf(!haveFixtures)("maps WooCommerce columns (kg->g, sale price, variations)", () => {
    const { records } = csvToRecords(file("woocommerce-export-sample.csv"));
    const rows = normalizeRows("woocommerce", records);
    expect(rows).toHaveLength(6);
    expect(rows[0].fields).toMatchObject({ sku: "WOO-TEE-001", price: "799", mrp: "999", weight_grams: "250", category: "Clothing" });
    expect(rows[1].fields).toMatchObject({ price: "2999", mrp: "2999" }); // no sale -> price = regular
    expect(rows[1].fields.image_urls).toBe("https://shop.example.com/wp-content/uploads/hp1.jpg|https://shop.example.com/wp-content/uploads/hp2.jpg");
    const hoodie = rows[2];
    expect(hoodie.fields.price).toBe("1799"); // lowest variation price
    expect(hoodie.fields.stock_qty).toBe("45"); // 20 + 25
    expect(hoodie.variants).toEqual([
      { typeName: "Variant", value: "S", stockQty: 20 },
      { typeName: "Variant", value: "M", stockQty: 25 },
    ]);
  });
  it("strips html", () => expect(stripHtml("<p>A &amp; B<br>C</p>")).toBe("A & B\nC"));
});

describe("validation rules", () => {
  const one = async (o: Record<string, string>, existing: any[] = []) => (await validate(`${HEAD}\n${row(o)}`, existing)).rows[0];
  it("accepts a good row as create", async () => {
    const r = await one({});
    expect(r.errors).toEqual([]);
    expect(r.action).toBe("create");
    expect(r.plan!.data).toMatchObject({ sku: "A1", status: "DRAFT", gstSlab: 12, weightGrams: 200, returnPolicy: "7_DAY_RETURN" });
  });
  it.each([
    [{ gst_slab: "15" }, "gst_slab"],
    [{ status: "ACTIVE" }, "status"],
    [{ weight_grams: "" }, "weight_grams"],
    [{ price: "1500", mrp: "1000" }, "price"],
    [{ price: "-5" }, "price"],
    [{ return_policy: "FOREVER" }, "return_policy"],
    [{ category: "Toys" }, "category"],
    [{ image_urls: "http://10.0.0.5/a.jpg" }, "image_urls"],
    [{ image_urls: "http://localhost/a.jpg" }, "image_urls"],
    [{ name: "x".repeat(201) }, "name"],
  ])("rejects %j", async (o, col) => {
    const r = await one(o as any);
    expect(r.action).toBe("error");
    expect(r.errors.map((e) => e.column)).toContain(col);
  });
  it("flags duplicate SKUs inside the file (case-insensitive)", async () => {
    const v = await validate(`${HEAD}\n${row({ sku: "dup" })}\n${row({ sku: "DUP" })}`);
    expect(v.rows.map((r) => r.action)).toEqual(["create", "error"]);
    expect(v.rows[1].errors[0].message).toMatch(/row 2/);
  });
  it("blocks unsafe image hosts", () => {
    for (const u of ["http://127.0.0.1/x.png", "https://169.254.169.254/x", "http://[::1]/x", "http://2130706433/x", "ftp://a.com/x", "https://a.com:8080/x", "https://u:p@a.com/x", "http://metadata.google.internal/x"]) {
      expect(checkImageUrl(u), u).not.toBeNull();
    }
    expect(checkImageUrl("https://cdn.example.com/a.jpg")).toBeNull();
  });
  it("SUBMIT goes to PENDING_APPROVAL; INACTIVE on a new product becomes DRAFT with a warning", async () => {
    expect((await one({ status: "SUBMIT" })).plan!.data.status).toBe("PENDING_APPROVAL");
    const r = await one({ status: "INACTIVE" });
    expect(r.plan!.data.status).toBe("DRAFT");
    expect(r.warnings.join(" ")).toMatch(/INACTIVE/);
  });
});

describe("create vs update planning", () => {
  const live = { id: "p1", sellerId: SELLER, sku: "A1", name: "Thing", status: "ACTIVE", price: 800, mrp: 1000, pendingPrice: null, description: null, category: "Fashion", weightGrams: 200, returnPolicy: "7_DAY_RETURN", imageUrls: null };
  it("update with changed price on a live SKU becomes a pending price request, never a live overwrite", async () => {
    const v = await validate(`${HEAD}\n${row({ price: "700", stock_qty: "9" })}`, [live]);
    const r = v.rows[0];
    expect(r.action).toBe("update");
    expect(r.plan!.data).toMatchObject({ pendingPrice: 700, price: 800, mrp: 1000, status: "ACTIVE", stockQty: 9 });
    expect(r.plan!.data.priceRequestedAt).toBeInstanceOf(Date);
    expect(r.plan!.data.sku).toBeUndefined();
  });
  it("material change on a live SKU sends it back to review", async () => {
    const r = (await validate(`${HEAD}\n${row({ name: "New name" })}`, [live])).rows[0];
    expect(r.plan!.data.status).toBe("PENDING_APPROVAL");
  });
  it("seller can pause an ACTIVE listing via INACTIVE", async () => {
    const r = (await validate(`${HEAD}\n${row({ status: "INACTIVE" })}`, [live])).rows[0];
    expect(r.plan!.data.status).toBe("INACTIVE");
  });
  it("errors for another seller's SKU and for a second pending price request", async () => {
    expect((await validate(`${HEAD}\n${row({})}`, [{ ...live, sellerId: "other" }])).rows[0].errors[0].message).toMatch(/another seller/);
    expect((await validate(`${HEAD}\n${row({ price: "700" })}`, [{ ...live, pendingPrice: 750 }])).rows[0].errors[0].message).toMatch(/already pending/);
  });
  it("non-live existing SKU updates price directly (like updateProduct)", async () => {
    const r = (await validate(`${HEAD}\n${row({ price: "700" })}`, [{ ...live, status: "DRAFT" }])).rows[0];
    expect(r.plan!.data).toMatchObject({ price: 700, status: "DRAFT" });
    expect(r.plan!.data.pendingPrice).toBeUndefined();
  });
  it("brand is locked to the onboarded business name", () => {
    const rows = normalizeRows("cikka", csvToRecords(`${HEAD}\n${row({ brand: "Other" })}`).records);
    const r = planRows(rows, new Map(), { sellerId: SELLER, brandName: "Real Co" })[0];
    expect(r.plan!.data.brandName).toBe("Real Co");
  });
  it("resolveUpdateStatus never returns ACTIVE for non-live products", () => {
    for (const s of ["DRAFT", "REJECTED", "PENDING_APPROVAL"]) for (const q of ["DRAFT", "INACTIVE", "SUBMIT"] as const)
      expect(resolveUpdateStatus(s, q, false).status).not.toBe("ACTIVE");
  });
});

describe("commitRows", () => {
  it("creates, updates and skips invalid rows, writing sellerId", async () => {
    const db = fakeDb([{ id: "p1", sellerId: SELLER, sku: "UPD", name: "Old", status: "DRAFT", price: 100, mrp: 200, pendingPrice: null }]);
    const csv = `${HEAD}\n${row({ sku: "NEW" })}\n${row({ sku: "UPD", price: "150" })}\n${row({ sku: "BAD", gst_slab: "7" })}`;
    const v = await validateBulk(db, { sellerId: SELLER }, csv);
    const s = await commitRows(db, SELLER, v.rows);
    expect(s).toMatchObject({ created: 1, updated: 1, skipped: 1, failed: 0 });
    expect(db.created[0]).toMatchObject({ sellerId: SELLER, sku: "NEW", status: "DRAFT" });
    expect(db.updated[0].id).toBe("p1");
  });
  it("falls back to per-row when a batch fails and reports the failed row", async () => {
    const db = fakeDb();
    db.tx.product.create = vi.fn(async ({ data }: any) => { if (data.sku === "B") throw Object.assign(new Error("dup"), { code: "P2002" }); return { id: "x" + data.sku }; });
    const v = await validateBulk(db, { sellerId: SELLER }, `${HEAD}\n${row({ sku: "A" })}\n${row({ sku: "B" })}`);
    const s = await commitRows(db, SELLER, v.rows);
    expect(s.created).toBe(1);
    expect(s.failed).toBe(1);
    expect(s.rows.find((r) => r.result === "failed")!.message).toMatch(/already exists/);
  });
});

describe("template + sample files", () => {
  it.skipIf(!haveFixtures)("template parses cleanly as two creates", async () => {
    const v = await validate(TEMPLATE_CSV);
    expect(v.format).toBe("cikka");
    expect([v.totalRows, v.validRows, v.errorRows]).toEqual([2, 2, 0]);
    expect(file("cikka-template.csv").split(/\r?\n/)[0]).toBe(HEAD);
  });
  it.skipIf(!haveFixtures).each([
    ["cikka-template.csv", "cikka", 2, 2, 0],
    ["test-products-valid.csv", "cikka", 12, 12, 0],
    ["test-products-with-errors.csv", "cikka", 12, 3, 9],
    ["shopify-export-sample.csv", "shopify", 6, 5, 1],
    ["woocommerce-export-sample.csv", "woocommerce", 6, 5, 1],
  ])("%s", async (name, format, total, ok, bad) => {
    const v = await validate(file(name));
    expect({ format: v.format, total: v.totalRows, valid: v.validRows, errors: v.errorRows }).toEqual({ format, total, valid: ok, errors: bad });
  });
});
