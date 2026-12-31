import { Router } from "express";
import { z } from "zod";
import { validate } from "../middleware/validate.middleware";
import {
  listAdminBanners,
  createAdminBanner,
  updateAdminBanner,
  deleteAdminBanner,
  getAdminBrandingConfig,
  updateAdminBrandingConfig,
  listBeautyProductsForBranding,
} from "../controllers/mallBranding.controller";

const router = Router();

const bannerSchema = z.object({
  title: z.string().min(1, "Banner title is required"),
  eyebrow: z.string().optional(),
  titleAccent: z.string().optional(),
  subtitle: z.string().optional(),
  badgeText: z.string().optional(),
  ctaText: z.string().optional(),
  imageUrl: z.string().optional(),
  animationPreset: z.enum(["santa-scooter", "confetti", "shimmer", "none"]).optional(),
  gradientColors: z.array(z.string()).min(2).max(4).optional(),
  accentColor: z.string().optional(),
  ctaBgColor: z.string().optional(),
  ctaTextColor: z.string().optional(),
  badgeBorderColor: z.string().optional(),
  badgeTextColor: z.string().optional(),
  targetCategory: z.string().optional(),
  festivalTag: z.string().optional(),
  startDate: z.string().nullable().optional(),
  endDate: z.string().nullable().optional(),
  priority: z.number().int().optional(),
  isActive: z.boolean().optional(),
  isDefault: z.boolean().optional(),
});

const updateBannerSchema = bannerSchema.partial();

const brandingConfigSchema = z.object({
  mallBgColor: z.string().optional(),
  headerBgColor: z.string().optional(),
  categoryThemes: z.record(z.string(), z.any()).optional(),
  featuredBeautyProductIds: z.array(z.string()).optional(),
  beautySectionTitle: z.string().optional(),
  beautySectionSubtitle: z.string().optional(),
});

router.get("/banners", listAdminBanners);
router.post("/banners", validate({ body: bannerSchema }), createAdminBanner);
router.patch("/banners/:id", validate({ body: updateBannerSchema }), updateAdminBanner);
router.delete("/banners/:id", deleteAdminBanner);

router.get("/branding", getAdminBrandingConfig);
router.put("/branding", validate({ body: brandingConfigSchema }), updateAdminBrandingConfig);

router.get("/beauty-products", listBeautyProductsForBranding);

export default router;

