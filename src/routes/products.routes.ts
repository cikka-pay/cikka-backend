import { Router } from "express";
import {
  listProducts,
  getProduct,
  createProduct,
  updateProduct,
  deleteProduct,
  updateVariant,
} from "../controllers/products.controller";
import { z } from "zod";
import { validate } from "../middleware/validate.middleware";

const router = Router();

const statusEnum = z.preprocess(
  (v) => (typeof v === "string" ? v.toUpperCase() : v),
  z.enum(["DRAFT", "PENDING_APPROVAL", "ACTIVE", "INACTIVE", "OUT_OF_STOCK", "REJECTED"])
).optional();

const productQuerySchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  status: statusEnum,
  category: z.string().optional(),
  q: z.string().optional(),
  sellerId: z.string().optional(),
});

const variantSchema = z.object({
  typeName: z.string(),
  value: z.string(),
  stockQty: z.number().int().min(0).optional(),
  price: z.number().positive().optional(),
});

const createProductSchema = z.object({
  name: z.string().min(1, "Name is required"),
  sku: z.string().min(1, "SKU is required"),
  category: z.string().optional(),
  description: z.string().optional(),
  mrp: z.number().positive().optional(),
  price: z.number().positive("Price is required"),
  gstSlab: z.number().int().optional().default(18),
  loyaltyPoints: z.number().int().min(0).optional(),
  stockQty: z.number().int().min(0).optional(),
  lowStockThreshold: z.number().int().min(0).optional(),
  weightGrams: z.number().positive().optional(),
  dimLengthCm: z.number().positive().optional(),
  dimWidthCm: z.number().positive().optional(),
  dimHeightCm: z.number().positive().optional(),
  fulfillmentType: z.enum(["SELF", "THREE_PL", "CIKKA"]).optional(),
  dispatchDays: z.string().optional(),
  imageUrls: z.array(z.string()).optional(),
  videoUrl: z.string().optional(),
  // Listing terms: validated in pickSellerProductFields. Without these zod strips them and the form 400s.
  brandName: z.string().optional().nullable(),
  returnPolicy: z.string().optional(),
  pickupAddress: z.any().optional(),
  status: statusEnum,
  variants: z.array(variantSchema).optional(),
});

const updateProductSchema = createProductSchema.partial();

const updateVariantSchema = z.object({
  stockQty: z.number().int().min(0).optional(),
  price: z.number().positive().optional(),
});

import { requireRole, requireSellerAuth, optionalAnyAuth } from "../middleware/auth.middleware";
import reviewsRoutes from "./reviews.routes";
import { bulkTemplate, bulkValidate, bulkCommit } from "../controllers/productsBulk.controller";
import { createRateLimiter } from "../middleware/rateLimit.middleware";

// Bulk CSV import (seller dashboard). MUST stay above "/:id". Body limit is a 4 MB json parser mounted in app.ts for /products/bulk;
// the 2 MB / 500-row caps are enforced in productBulkImport.service.
const bulkValidateLimiter = createRateLimiter({
  windowMs: 10 * 60_000, max: 30,
  key: (req) => (req.seller?.id ? `bulkval:${req.seller.id}` : null),
  body: { error: "Too many import attempts. Please try again in a few minutes." },
});
const bulkCommitLimiter = createRateLimiter({
  windowMs: 10 * 60_000, max: 10,
  key: (req) => (req.seller?.id ? `bulkcommit:${req.seller.id}` : null),
  body: { error: "Too many import attempts. Please try again in a few minutes." },
});
router.get("/bulk/template", requireSellerAuth, requireRole(["ADMIN", "EXECUTIVE"]), bulkTemplate);
router.post("/bulk/validate", requireSellerAuth, requireRole(["ADMIN", "EXECUTIVE"]), bulkValidateLimiter, bulkValidate);
router.post("/bulk/commit", requireSellerAuth, requireRole(["ADMIN", "EXECUTIVE"]), bulkCommitLimiter, bulkCommit);

// Public for active Mall browsing; seller/admin tokens scope or unlock all statuses
router.get("/", optionalAnyAuth, validate({ query: productQuerySchema }), listProducts);
router.get("/:id", optionalAnyAuth, getProduct);
router.use("/:id/reviews", reviewsRoutes);

// Creation and modification allowed for ADMIN and EXECUTIVE on seller endpoints
router.post("/", requireSellerAuth, requireRole(["ADMIN", "EXECUTIVE"]), validate({ body: createProductSchema }), createProduct);
router.patch("/:id", requireSellerAuth, requireRole(["ADMIN", "EXECUTIVE"]), validate({ body: updateProductSchema }), updateProduct);
router.patch("/:id/variants/:variantId", requireSellerAuth, requireRole(["ADMIN", "EXECUTIVE"]), validate({ body: updateVariantSchema }), updateVariant);
router.delete("/:id", requireSellerAuth, requireRole(["ADMIN", "EXECUTIVE"]), deleteProduct);

export default router;
