# Bulk product import (seller dashboard)

Sellers upload one CSV instead of using Add Product per SKU. Shopify and WooCommerce product-export CSVs are accepted as-is
(auto-detected from headers). No Shopify/Woo API or OAuth - out of scope.

## Flow
`Import CSV` (Products page) -> `POST /api/products/bulk/validate` (saves nothing) -> preview -> `POST /api/products/bulk/commit`.
Commit re-validates the CSV server-side; client validation is never trusted.

## Endpoints (all `requireSellerAuth` + `requireRole(["ADMIN","EXECUTIVE"])`, registered above `/:id`)
| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/api/products/bulk/template` | - | CSV attachment (header + 2 examples) |
| POST | `/api/products/bulk/validate` | `{ csv, filename? }` | `{ format, totalRows, validRows, errorRows, createCount, updateCount, rows:[{row, sku, action:'create'|'update'|'error', errors:[{column,message}], warnings:[], data}] }` |
| POST | `/api/products/bulk/commit` | `{ csv, skipInvalid? (default true) }` | `{ format, totalRows, created, updated, skipped, failed, rows:[{row, sku, result, id?, message?, warnings}] }` |

Rate limits (per seller, in-memory): validate 30 / 10 min, commit 10 / 10 min. The JSON body uses the app's global parser (50 MB);
the real caps are enforced in the service. The same verified / non-suspended seller gate as Add Product applies (403 otherwise).

## Template columns
`sku*, name*, brand, category*, description, mrp, price*, gst_slab, stock_qty, low_stock_threshold, weight_grams*, length_cm, width_cm, height_cm, return_policy*, dispatch_days (same|1-2|3-5), image_urls (pipe-separated), status (DRAFT|INACTIVE|SUBMIT)`  (* required)

## Rules
- **Status**: only `DRAFT` (default) or `INACTIVE`; `ACTIVE` / anything else is a row error. `SUBMIT` (alias `PENDING_APPROVAL`) mirrors the form's submit button -> `PENDING_APPROVAL`. Nothing here can make a product live; only admin approval does.
  New product: DRAFT -> DRAFT, SUBMIT -> PENDING_APPROVAL, INACTIVE -> DRAFT + warning (createProduct only allows those two).
  Existing product: follows updateProduct's seller rules (live + material change -> PENDING_APPROVAL; ACTIVE + INACTIVE -> INACTIVE; otherwise status kept).
- **Matching** by SKU (uppercased, as the form does), scoped to the seller. Same seller -> update; another seller's SKU -> row error; unknown -> create.
- **Price**: a changed price/MRP on a live (ACTIVE/INACTIVE/OUT_OF_STOCK) product is stored as `pendingPrice/pendingMrp/priceRequestedAt`, live price untouched, plus the same seller notification. A second request while one is pending is a row error. Non-live products take the price directly (as updateProduct does).
- **Validation** reuses `pickSellerProductFields`/`needsReReview` (productListing.service) and mirrors createProduct/updateProduct: category (the form's 5 options + aliases), gst slab 0|5|12|18|28 (default 18), weight required 1-100000 g, return policy one of 5 codes, price > 0, price <= MRP (blank MRP on create = price, like the form), brand locked to the onboarded business name, no commission/tier fields (DB defaults, same as createProduct).
- **Images**: `image_urls` are stored as-is (the existing API stores any URL strings; nothing is fetched or re-hosted). Only public http(s) URLs on port 80/443 with a real domain; credentials, IP hosts, localhost/.local/.internal and private/link-local ranges are rejected (SSRF guard). Max 8 per product.
- **Variants**: not imported. Shopify (extra variant rows per Handle) / Woo (variation rows) collapse to one product (first variant's data; Woo parent price comes from the first variation when empty) with warning "N variants skipped".
- **Limits**: 2 MB, 500 rows, UTF-8 (BOM stripped), quoted fields/commas/newlines/CRLF supported (own parser, no new dependency).
- **Commit** runs in transactions of 50 rows; if a batch fails it retries row-by-row so one bad row (e.g. SKU taken meanwhile) only fails itself (`failed` count).

## Shopify / WooCommerce mapping
Shopify: Handle (group), Title->name, Body (HTML)->description (tags stripped), Vendor->brand, Type (else first segment of Product Category)->category, Variant SKU->sku (falls back to Handle), Variant Price->price, Compare At->mrp (ignored if below price), Variant Inventory Qty->stock, Variant Grams->weight, Image Src (all rows of the handle)->images, Status->DRAFT.
WooCommerce: SKU, Name, Description (HTML stripped), Regular price->mrp, Sale price->price (else regular), Stock, Weight (kg)->grams, L/W/H (cm), first of Categories->category, Images (comma separated), Published->DRAFT.

## Code map
`src/services/productBulkImport.service.ts` (pure: parseCsv, detectFormat, normalizeRows, parseRowFields, planRows; DB: validateBulk read-only, commitRows), `src/controllers/productsBulk.controller.ts`, routes in `products.routes.ts`, tests `src/__tests__/unit/product-bulk-import.test.ts`.
