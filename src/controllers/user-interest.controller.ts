import { Request, Response } from "express";
import { prisma } from "../config/prisma";
import { asyncHandler } from "../utils/asyncHandler";
import { canonicalCategory } from "../services/notificationAdmin.service";

const TYPES = new Set(["VIEW_PRODUCT", "VIEW_CATEGORY", "WISHLIST_ADD"]);
const MAX_EVENTS = 50;
const DEDUPE_MS = 60 * 60 * 1000; // same user+type+category(+product) counted once per hour

/**
 * POST /api/user/interest-events — the app reports what the shopper browses.
 * Body: { events: [{ type, productId?, category? }] }. Fire-and-forget on the client; always 202 on valid auth.
 */
export const recordInterestEvents = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) {
    res.status(401).json({ success: false, error: "Authentication required" });
    return;
  }
  const raw = Array.isArray(req.body?.events) ? req.body.events.slice(0, MAX_EVENTS) : [];
  const since = new Date(Date.now() - DEDUPE_MS);
  let stored = 0;

  for (const e of raw) {
    const type = String(e?.type || "");
    if (!TYPES.has(type)) continue;
    const productId = e?.productId ? String(e.productId).slice(0, 64) : null;

    let category: string | null = null;
    if (productId) {
      const p = await prisma.product.findUnique({ where: { id: productId }, select: { category: true } });
      category = canonicalCategory(p?.category);
    } else if (type === "VIEW_CATEGORY") {
      category = canonicalCategory(e?.category);
    }
    if (!category) continue;

    const dup = await prisma.productInterestEvent.findFirst({
      where: { userId, type, category, productId, createdAt: { gte: since } },
      select: { id: true },
    });
    if (dup) continue;
    await prisma.productInterestEvent.create({ data: { userId, type, category, productId } });
    stored++;
  }
  res.status(202).json({ success: true, stored });
});
