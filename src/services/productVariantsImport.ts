/**
 * Turns a store's variant rows (Shopify / WooCommerce / Shopify API) into Cikka's variant model.
 *
 * Cikka stores ONE choice per row (typeName "Size" + value "M", with its own price and stock); the app
 * picks the row for the size and/or colour the buyer chose. It does not store size x colour combinations.
 * So for every option (Size, Color...) we create one row per distinct value:
 *   - stock = total stock of all combinations that use this value
 *   - price = that value's price when every combination using it has the same price, otherwise the
 *             product's base price (and a warning tells the seller to review)
 * The product's own price becomes the LOWEST variant price (what stores show as "from").
 */
export interface RawVariant { options: string[]; price: number; compareAt?: number; qty: number }
export interface VariantInput { typeName: string; value: string; stockQty: number; price?: number }
export interface DerivedVariants {
  variants: VariantInput[];
  basePrice?: number; baseMrp?: number; totalQty: number; warnings: string[];
}

export const MAX_VARIANT_ROWS = 100;
const clean = (s: string) => (s || "").replace(/\s+/g, " ").trim();
const NO_OPTION = /^(title|default title|default)$/i;

export function typeLabel(name: string, index: number): string {
  const n = clean(name);
  if (!n || NO_OPTION.test(n)) return `Option ${index + 1}`;
  if (/^colou?r$/i.test(n)) return "Color";
  return n.charAt(0).toUpperCase() + n.slice(1, 50);
}

export function deriveVariants(optionNames: string[], raws: RawVariant[]): DerivedVariants {
  const warnings: string[] = [];
  const valid = raws.filter((r) => Number.isFinite(r.price) && r.price > 0);
  const totalQty = raws.reduce((a, r) => a + (Number.isFinite(r.qty) && r.qty > 0 ? Math.floor(r.qty) : 0), 0);
  if (valid.length === 0) return { variants: [], totalQty, warnings };

  const cheapest = valid.reduce((m, r) => (r.price < m.price ? r : m), valid[0]);
  const basePrice = cheapest.price;
  const baseMrp = cheapest.compareAt && cheapest.compareAt >= basePrice ? cheapest.compareAt : undefined;

  const optionCount = optionNames.filter((n, i) => clean(n) && !NO_OPTION.test(clean(n)) || raws.some((r) => clean(r.options[i] || "") && !NO_OPTION.test(clean(r.options[i] || "")))).length;
  const real = valid.filter((r) => r.options.some((o) => clean(o) && !NO_OPTION.test(clean(o))));
  // A single "Default Title" variant (or no option values at all) means the product has no variants.
  if (valid.length === 1 || real.length === 0) return { variants: [], basePrice, baseMrp, totalQty, warnings };

  const rows = new Map<string, { typeName: string; value: string; qty: number; prices: Set<number> }>();
  const dims = Math.max(optionNames.length, ...raws.map((r) => r.options.length), 0);
  for (let i = 0; i < dims; i++) {
    const typeName = typeLabel(optionNames[i] || "", i);
    for (const r of raws) {
      const value = clean(r.options[i] || "").slice(0, 50);
      if (!value || NO_OPTION.test(value)) continue;
      const key = `${typeName.toLowerCase()}\u0000${value.toLowerCase()}`;
      const cur = rows.get(key) || { typeName, value, qty: 0, prices: new Set<number>() };
      cur.qty += Number.isFinite(r.qty) && r.qty > 0 ? Math.floor(r.qty) : 0;
      if (Number.isFinite(r.price) && r.price > 0) cur.prices.add(Math.round(r.price * 100) / 100);
      rows.set(key, cur);
    }
  }

  let mixed = false;
  let variants: VariantInput[] = [...rows.values()].map((v) => {
    const prices = [...v.prices];
    let price: number | undefined;
    if (prices.length === 1 && Math.abs(prices[0] - basePrice) > 0.001) price = prices[0];
    else if (prices.length > 1) mixed = true; // differs across combinations: keep the base price
    return { typeName: v.typeName, value: v.value, stockQty: v.qty, ...(price !== undefined ? { price } : {}) };
  });

  if (optionCount > 1) {
    warnings.push("This product has several options (e.g. size and colour). Cikka lists each option's choices separately, so stock for a choice is the total across all combinations - please review stock.");
  }
  if (mixed && optionCount > 1) {
    // Combinations are priced differently but Cikka picks ONE choice per option: per-choice prices would be wrong
    // for some combinations, so every choice uses the base price until the seller reviews.
    variants = variants.map(({ price: _p, ...rest }) => rest);
  }
  if (mixed) warnings.push("Prices differ between combinations of this product. The lowest price is used as the base price; review the variant prices before approval.");
  if (variants.length > MAX_VARIANT_ROWS) {
    variants = variants.slice(0, MAX_VARIANT_ROWS);
    warnings.push(`Only the first ${MAX_VARIANT_ROWS} variant choices were imported`);
  }
  return { variants, basePrice, baseMrp, totalQty, warnings };
}

/** Last-line validation of variant rows coming from any importer. */
export function sanitizeVariants(input: VariantInput[] | undefined): { variants?: VariantInput[]; errors: string[] } {
  if (!input || input.length === 0) return { errors: [] };
  const errors: string[] = [];
  const seen = new Set<string>();
  const out: VariantInput[] = [];
  for (const v of input) {
    const typeName = clean(v.typeName).slice(0, 50), value = clean(v.value).slice(0, 50);
    if (!typeName || !value) { errors.push("A variant is missing its type or value"); continue; }
    const key = `${typeName.toLowerCase()}\u0000${value.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const stockQty = Number.isFinite(v.stockQty) && v.stockQty > 0 ? Math.min(Math.floor(v.stockQty), 10_000_000) : 0;
    const price = v.price !== undefined && Number.isFinite(v.price) && v.price > 0 && v.price < 100_000_000 ? Math.round(v.price * 100) / 100 : undefined;
    out.push({ typeName, value, stockQty, ...(price !== undefined ? { price } : {}) });
  }
  if (out.length > MAX_VARIANT_ROWS) errors.push(`At most ${MAX_VARIANT_ROWS} variant choices per product`);
  return { variants: out.slice(0, MAX_VARIANT_ROWS), errors };
}
