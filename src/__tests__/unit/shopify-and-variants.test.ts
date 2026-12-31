import { describe, it, expect, vi, beforeEach } from "vitest";
import crypto from "node:crypto";
import axios from "axios";
import { prisma } from "../../config/prisma";
import { encryptString } from "../../utils/fieldEncryption";
import { applyImportDefaults, sellerImportCategories,
  normalizeShop, makeState, readState, verifyOAuthHmac, verifyWebhookHmac, shopifyProductToRow, weightToGrams, buildInstallUrl,
  mapShopifyCategory, fetchShopifyProducts, getAccessToken,
} from "../../services/shopify.service";
import { deriveVariants, sanitizeVariants } from "../../services/productVariantsImport";
import { isPrivateAddress } from "../../utils/ssrf";
import { downloadImageSafe, rehostImages } from "../../services/imageRehost.service";
import * as uploadService from "../../services/upload.service";
import { planRows, commitRows, parseRowFields } from "../../services/productBulkImport.service";

describe("Shopify OAuth helpers", () => {
  it("accepts only real .myshopify.com store addresses", () => {
    expect(normalizeShop("My-Store")).toBe("my-store.myshopify.com");
    expect(normalizeShop("https://my-store.myshopify.com/admin")).toBe("my-store.myshopify.com");
    expect(normalizeShop("evil.com")).toBeNull();
    expect(normalizeShop("my-store.myshopify.com.evil.com")).toBeNull();
    expect(normalizeShop("169.254.169.254")).toBeNull();
    expect(normalizeShop("")).toBeNull();
  });
  it("state is tied to the seller + shop and expires", () => {
    const s = makeState("seller-1", "a.myshopify.com", 1_000);
    expect(readState(s, 2_000)).toEqual({ sellerId: "seller-1", shop: "a.myshopify.com" });
    expect(readState(s, 1_000 + 11 * 60_000)).toBeNull();
    expect(readState(s.slice(0, -2) + "xx", 2_000)).toBeNull();
    expect(readState("garbage")).toBeNull();
  });
  it("verifies Shopify's OAuth hmac and rejects tampering", () => {
    const secret = "shpss_test";
    const q: Record<string, string> = { code: "abc", shop: "a.myshopify.com", state: "s", timestamp: "123" };
    const msg = Object.keys(q).sort().map((k) => `${k}=${q[k]}`).join("&");
    const hmac = crypto.createHmac("sha256", secret).update(msg).digest("hex");
    expect(verifyOAuthHmac({ ...q, hmac }, secret)).toBe(true);
    expect(verifyOAuthHmac({ ...q, shop: "b.myshopify.com", hmac }, secret)).toBe(false);
    expect(verifyOAuthHmac(q, secret)).toBe(false);
  });
  it("verifies webhook hmac over the raw body", () => {
    const secret = "shpss_test"; const raw = Buffer.from('{"a":1}');
    const h = crypto.createHmac("sha256", secret).update(raw).digest("base64");
    expect(verifyWebhookHmac(raw, h, secret)).toBe(true);
    expect(verifyWebhookHmac(Buffer.from('{"a":2}'), h, secret)).toBe(false);
    expect(verifyWebhookHmac(raw, undefined, secret)).toBe(false);
  });
  it("builds the install URL only when configured", () => {
    delete process.env.SHOPIFY_API_KEY;
    expect(() => buildInstallUrl("s1", "a")).toThrow(/not set up/);
    process.env.SHOPIFY_API_KEY = "key"; process.env.SHOPIFY_API_SECRET = "sec"; process.env.SHOPIFY_APP_URL = "https://api.example.com";
    const u = new URL(buildInstallUrl("s1", "a"));
    expect(u.host).toBe("a.myshopify.com");
    expect(u.searchParams.get("client_id")).toBe("key");
    expect(u.searchParams.get("redirect_uri")).toBe("https://api.example.com/api/shopify/callback");
    expect(u.searchParams.get("scope")).toContain("read_products");
    expect(() => buildInstallUrl("s1", "evil.com")).toThrow(/myshopify/);
  });
});

describe("variants", () => {
  it("one option: per-value stock and price, base price = lowest", () => {
    const d = deriveVariants(["Size"], [
      { options: ["S"], price: 999, compareAt: 1299, qty: 10 },
      { options: ["M"], price: 999, compareAt: 1299, qty: 5 },
      { options: ["XL"], price: 1199, qty: 2 },
    ]);
    expect(d.basePrice).toBe(999); expect(d.baseMrp).toBe(1299); expect(d.totalQty).toBe(17);
    expect(d.variants).toEqual([
      { typeName: "Size", value: "S", stockQty: 10 },
      { typeName: "Size", value: "M", stockQty: 5 },
      { typeName: "Size", value: "XL", stockQty: 2, price: 1199 },
    ]);
  });
  it("two options become separate choices with a review warning", () => {
    const d = deriveVariants(["Size", "Colour"], [
      { options: ["S", "Red"], price: 500, qty: 3 }, { options: ["S", "Blue"], price: 500, qty: 4 },
      { options: ["M", "Red"], price: 500, qty: 5 },
    ]);
    expect(d.variants.find((v) => v.typeName === "Color" && v.value === "Red")!.stockQty).toBe(8);
    expect(d.variants.find((v) => v.typeName === "Size" && v.value === "S")!.stockQty).toBe(7);
    expect(d.warnings.join(" ")).toContain("several options");
  });
  it("default-title / single variant products have no variants", () => {
    expect(deriveVariants(["Title"], [{ options: ["Default Title"], price: 10, qty: 4 }]).variants).toEqual([]);
  });
  it("mixed prices across combinations warn and keep the base price", () => {
    const d = deriveVariants(["Size", "Color"], [
      { options: ["S", "Red"], price: 100, qty: 1 }, { options: ["S", "Blue"], price: 150, qty: 1 },
    ]);
    expect(d.warnings.join(" ")).toContain("Prices differ");
    expect(d.variants.every((v) => v.price === undefined)).toBe(true); // no per-choice prices that could be wrong for some combinations
  });
  it("sanitize drops blanks and duplicates", () => {
    const r = sanitizeVariants([{ typeName: "Size", value: "M", stockQty: -3 }, { typeName: "size", value: "m", stockQty: 4 }, { typeName: "", value: "x", stockQty: 1 }]);
    expect(r.variants).toEqual([{ typeName: "Size", value: "M", stockQty: 0 }]);
    expect(r.errors).toHaveLength(1);
  });
});

describe("Shopify product mapping", () => {
  it("maps a multi-variant product with images, weight and lowest price", () => {
    const row = shopifyProductToRow({
      handle: "tee", title: "Tee", descriptionHtml: "<p>Soft</p>", vendor: "Aura", productType: "Fashion",
      options: [{ name: "Size" }],
      images: { nodes: [{ url: "https://cdn.shopify.com/a.jpg" }, { url: "https://cdn.shopify.com/b.jpg" }] },
      variants: { nodes: [
        { sku: "TEE-S", price: "499.00", compareAtPrice: "699.00", inventoryQuantity: 4, selectedOptions: [{ name: "Size", value: "S" }], inventoryItem: { measurement: { weight: { unit: "GRAMS", value: 200 } } } },
        { sku: "TEE-M", price: "499.00", compareAtPrice: "699.00", inventoryQuantity: 6, selectedOptions: [{ name: "Size", value: "M" }] },
      ] },
    }, 2);
    expect(row.fields).toMatchObject({ sku: "TEE-S", name: "Tee", brand: "Aura", price: "499", mrp: "699", stock_qty: "10", weight_grams: "200", description: "Soft" });
    expect(row.fields.image_urls).toBe("https://cdn.shopify.com/a.jpg|https://cdn.shopify.com/b.jpg");
    expect(row.variants).toHaveLength(2);
  });
  it("converts weights", () => { expect(weightToGrams({ unit: "KILOGRAMS", value: 1.5 })).toBe("1500"); expect(weightToGrams(null)).toBe(""); });
});

describe("safe image download + re-hosting", () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40)]);
  beforeEach(() => vi.restoreAllMocks());

  it("flags private addresses", () => {
    for (const ip of ["127.0.0.1", "10.0.0.5", "192.168.1.1", "169.254.169.254", "::1", "fd00::1", "::ffff:10.0.0.1"]) expect(isPrivateAddress(ip)).toBe(true);
    for (const ip of ["8.8.8.8", "2606:4700:4700::1111"]) expect(isPrivateAddress(ip)).toBe(false);
  });
  it("downloads a real image and rejects non-images", async () => {
    vi.spyOn(axios, "get").mockResolvedValueOnce({ status: 200, data: png, headers: {} } as any);
    expect((await downloadImageSafe("https://cdn.example.com/a.png")).mime).toBe("image/png");
    vi.spyOn(axios, "get").mockResolvedValueOnce({ status: 200, data: Buffer.from("<html>not an image at all</html>"), headers: {} } as any);
    await expect(downloadImageSafe("https://cdn.example.com/x")).rejects.toThrow(/not a JPEG/);
    vi.spyOn(axios, "get").mockResolvedValueOnce({ status: 404, data: Buffer.alloc(0), headers: {} } as any);
    await expect(downloadImageSafe("https://cdn.example.com/y")).rejects.toThrow(/404/);
  });
  it("follows redirects but each hop goes through the safe agent", async () => {
    const get = vi.spyOn(axios, "get")
      .mockResolvedValueOnce({ status: 302, data: Buffer.alloc(0), headers: { location: "https://img.example.com/real.png" } } as any)
      .mockResolvedValueOnce({ status: 200, data: png, headers: {} } as any);
    await downloadImageSafe("https://cdn.example.com/r");
    expect(get).toHaveBeenCalledTimes(2);
    expect((get.mock.calls[1][1] as any).httpsAgent).toBeDefined();
  });
  it("copies images to Cikka storage, skips failures and reports them", async () => {
    vi.spyOn(axios, "get").mockResolvedValueOnce({ status: 200, data: png, headers: {} } as any).mockResolvedValueOnce({ status: 500, data: Buffer.alloc(0), headers: {} } as any);
    vi.spyOn(uploadService, "uploadFile").mockResolvedValue({ url: "https://api.cikka.club/files/products/seller-s1/x.png", key: "products/seller-s1/x.png" } as any);
    const r = await rehostImages(["https://cdn.example.com/a.png", "https://cdn.example.com/b.png", "https://api.cikka.club/files/products/seller-s1/old.png"], "s1");
    expect(r.urls).toContain("https://api.cikka.club/files/products/seller-s1/x.png");
    expect(r.urls).toContain("https://api.cikka.club/files/products/seller-s1/old.png"); // already hosted: untouched
    expect(r.urls).toHaveLength(2);
    expect(r.warnings.join(" ")).toContain("b.png");
  });
});

describe("variants through plan + commit", () => {
  const f = (o: any = {}) => ({ sku: "A1", name: "Tee", category: "Fashion", price: "500", stock_qty: "10", weight_grams: "200", return_policy: "7_DAY_RETURN", ...o });
  it("create plan carries nested variants; update syncs them and never deletes", async () => {
    const ctx = { sellerId: "s1", brandName: "Aura" };
    const rows = [{ rowNumber: 2, fields: f(), warnings: [], variants: [{ typeName: "Size", value: "M", stockQty: 4 }] }] as any;
    const created = planRows(rows, new Map(), ctx);
    expect(created[0].errors).toEqual([]);
    expect((created[0].plan!.data as any).variants.create).toEqual([{ typeName: "Size", value: "M", stockQty: 4 }]);

    const existing = new Map([["A1", { id: "p1", sellerId: "s1", sku: "A1", status: "DRAFT", price: 500, mrp: null, pendingPrice: null, variants: [{ id: "v1", typeName: "Size", value: "S", stockQty: 3 }] }]]);
    const upd = planRows(rows, existing as any, ctx);
    expect(upd[0].plan!.variants).toEqual([{ typeName: "Size", value: "M", stockQty: 4 }]);

    const tx: any = {
      product: { update: vi.fn().mockResolvedValue({ id: "p1" }) },
      productVariant: { findMany: vi.fn().mockResolvedValue([{ id: "v1", typeName: "Size", value: "S", stockQty: 3 }]), update: vi.fn(), create: vi.fn() },
    };
    const db: any = { $transaction: async (fn: any) => fn(tx), product: {}, };
    await commitRows(db, "s1", upd);
    expect(tx.productVariant.create).toHaveBeenCalledWith({ data: { productId: "p1", typeName: "Size", value: "M", stockQty: 4 } });
    expect(tx.productVariant.update).toHaveBeenCalledWith({ where: { id: "v1" }, data: { stockQty: 0 } }); // no longer listed -> stock 0, not deleted
  });
  it("parseRowFields still validates the base row", () => { expect(parseRowFields(f({ price: "" })).errors.length).toBeGreaterThan(0); });
});

describe("Shopify live API handling", () => {
  beforeEach(() => vi.restoreAllMocks());
  const node = (sku: string) => ({ sku, price: "10" });

  it("maps free-text product types to Cikka categories", () => {
    expect(mapShopifyCategory("fashion")).toBe("Fashion");
    expect(mapShopifyCategory("T-Shirts")).toBe("Fashion");
    expect(mapShopifyCategory("", "Health & Beauty > Personal Care")).toBe("Beauty");
    expect(mapShopifyCategory("Wireless Earbuds")).toBe("Electronics");
    expect(mapShopifyCategory("Gift Card")).toBe("Gift Card");
  });

  it("fetches the remaining variant pages and retries when throttled", async () => {
    const post = vi.spyOn(axios, "post")
      .mockResolvedValueOnce({ status: 200, data: { errors: [{ extensions: { code: "THROTTLED" } }] } } as any)
      .mockResolvedValueOnce({ status: 200, data: { data: { products: { pageInfo: { hasNextPage: false }, nodes: [
        { id: "gid://1", handle: "a", title: "A", variants: { pageInfo: { hasNextPage: true, endCursor: "c" }, nodes: [node("1")] } },
      ] } } } } as any)
      .mockResolvedValueOnce({ status: 200, data: { data: { product: { variants: { pageInfo: { hasNextPage: false }, nodes: [node("2")] } } } } } as any);
    const out = await fetchShopifyProducts("a.myshopify.com", "t");
    expect(out[0].variants!.nodes.map((v) => v.sku)).toEqual(["1", "2"]);
    expect(post).toHaveBeenCalledTimes(3);
  });

  const conn = (expiresInMs: number) => ({
    id: "c", sellerId: "s1", shop: "a.myshopify.com", accessToken: encryptString("old"), refreshToken: encryptString("r1"),
    accessTokenExpiresAt: new Date(Date.now() + expiresInMs), refreshTokenExpiresAt: null,
  }) as any;

  it("reuses a fresh token and renews an expired one, saving the new pair", async () => {
    const post = vi.spyOn(axios, "post").mockResolvedValue({ status: 200, data: { access_token: "new", refresh_token: "r2", expires_in: 3600 } } as any);
    const save = vi.spyOn(prisma.shopifyConnection, "updateMany").mockResolvedValue({ count: 1 } as any);
    expect(await getAccessToken(conn(30 * 60_000))).toBe("old");
    expect(post).not.toHaveBeenCalled();
    const [x, y] = await Promise.all([getAccessToken(conn(-1)), getAccessToken(conn(-1))]);
    expect([x, y]).toEqual(["new", "new"]);
    expect(post).toHaveBeenCalledTimes(1);
    expect(String(post.mock.calls[0][1])).toContain("grant_type=refresh_token");
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("asks the seller to reconnect when the refresh token is dead", async () => {
    vi.spyOn(axios, "post").mockResolvedValue({ status: 401, data: { error: "invalid_grant" } } as any);
    await expect(getAccessToken(conn(-1))).rejects.toThrow(/reconnect/);
  });
});

describe("Shopify seller categories", () => {
  it("maps onboarding names to product categories", () => {
    expect(sellerImportCategories({ productCategories: ["Cosmetics", "Perfumes"] })).toEqual(["Beauty"]);
    expect(sellerImportCategories({ productCategories: ["Cosmetics", "Bags"] })).toEqual(["Beauty", "Fashion"]);
    expect(sellerImportCategories({ businessCategory: "Fashion" })).toEqual(["Fashion"]);
    expect(sellerImportCategories(null)).toHaveLength(5);
  });
});

describe("Shopify import defaults", () => {
  const rows = [
    { rowNumber: 2, warnings: [], fields: { sku: "A", name: "A", category: "snowboard", price: "10", weight_grams: "", return_policy: "7_DAY_RETURN" } },
    { rowNumber: 3, warnings: [], fields: { sku: "B", name: "B", category: "Beauty", price: "10", weight_grams: "200", return_policy: "7_DAY_RETURN" } },
  ];

  it("fills only the missing category and weight", () => {
    const [a, b] = applyImportDefaults(rows, { defaultCategory: "Lifestyle", defaultWeightGrams: 500 });
    expect(a.fields.category).toBe("Lifestyle");
    expect(a.fields.weight_grams).toBe("500");
    expect(b.fields.category).toBe("Beauty");
    expect(b.fields.weight_grams).toBe("200");
  });

  it("lets a per-product value win over the default, still only for gaps", () => {
    const [a, b] = applyImportDefaults(rows, { defaultWeightGrams: 500, overrides: { a: { weightGrams: 3200, category: "Home" }, B: { weightGrams: 9 } } });
    expect(a.fields.weight_grams).toBe("3200");
    expect(a.fields.category).toBe("Home");
    expect(b.fields.weight_grams).toBe("200");
  });

  it("ignores values Cikka does not accept", () => {
    expect(applyImportDefaults(rows, { defaultCategory: "Snow", defaultWeightGrams: -1 })).toEqual(rows);
  });
});
