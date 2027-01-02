import { sellerWantsWhatsapp } from "../services/sellerChannels.service";
import { prisma } from "../config/prisma";
import { config } from "../config/env";
import { NotificationType, OrderStatus } from "../generated/prisma/client";
import { isSafeKey } from "../external/storage/storage.utils";
import { metaWhatsAppService } from "./meta-whatsapp.service";
import { createUserNotificationSafely } from "../utils/userNotifications";

/** Reason ids that make a return a "damaged / defective" claim (the app sends DAMAGED). */
export const DAMAGE_REASON_IDS = ["DAMAGED", "DEFECTIVE", "DAMAGED_OR_DEFECTIVE"] as const;
export const DAMAGE_RESOLUTIONS = ["REPLACEMENT", "REFUND"] as const;
export type DamageResolution = (typeof DAMAGE_RESOLUTIONS)[number];
export const MAX_DAMAGE_PHOTOS = 2;
export const DAMAGE_SLA_HOURS = 4;

export const isDamageReason = (reason: unknown): boolean =>
  typeof reason === "string" && (DAMAGE_REASON_IDS as readonly string[]).includes(reason.trim().toUpperCase());

export type PhotoCheck =
  | { ok: true; photos: string[] }
  | { ok: false; httpStatus: number; code: "PHOTOS_REQUIRED" | "TOO_MANY_PHOTOS" | "INVALID_PHOTO_URL"; error: string };

/** Key of one of OUR uploads (`returns/...`) from a URL/path, or null when the URL is not ours. */
export function ownReturnPhotoKey(raw: unknown, baseUrl: string = config.publicBaseUrl): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s || s.length > 800) return null;
  let path = s;
  if (/^[a-z][a-z0-9+.-]*:/i.test(s) || s.startsWith("//")) {
    // Absolute URL: must be https?:// on exactly our configured public host.
    let u: URL;
    let ours: URL;
    try {
      u = new URL(s);
      ours = new URL(baseUrl);
    } catch {
      return null;
    }
    if (!/^https?:$/.test(u.protocol) || u.origin !== ours.origin || u.username || u.password) return null;
    path = u.pathname;
  } else if (!s.startsWith("/")) {
    return null;
  } else {
    path = s.split(/[?#]/)[0];
  }
  const m = /^\/(?:api\/)?files\/(.+)$/.exec(path);
  if (!m) return null;
  let key: string;
  try {
    key = m[1].split("/").map(decodeURIComponent).join("/");
  } catch {
    return null;
  }
  if (!isSafeKey(key) || key.split("/")[0] !== "returns") return null;
  return key;
}

/** 1-2 photos, each one of our own `/files/returns/...` uploads. */
export function validateDamagePhotos(photos: unknown, baseUrl: string = config.publicBaseUrl): PhotoCheck {
  if (!Array.isArray(photos) || photos.length === 0) {
    return { ok: false, httpStatus: 400, code: "PHOTOS_REQUIRED", error: "Add 1 or 2 photos of the damaged or defective item." };
  }
  if (photos.length > MAX_DAMAGE_PHOTOS) {
    return { ok: false, httpStatus: 400, code: "TOO_MANY_PHOTOS", error: `You can attach at most ${MAX_DAMAGE_PHOTOS} photos.` };
  }
  const out: string[] = [];
  for (const p of photos) {
    if (ownReturnPhotoKey(p, baseUrl) === null) {
      return { ok: false, httpStatus: 400, code: "INVALID_PHOTO_URL", error: "Photos must be uploaded through the Cikka app (/uploads/media?folder=returns)." };
    }
    const url = String(p).trim();
    if (!out.includes(url)) out.push(url);
  }
  return { ok: true, photos: out };
}

export const isValidResolution = (r: unknown): r is DamageResolution =>
  typeof r === "string" && (DAMAGE_RESOLUTIONS as readonly string[]).includes(r);

export class ReplacementError extends Error {
  constructor(public code: "OUT_OF_STOCK" | "NOT_REPLACEMENT_CLAIM" | "NO_ITEM", message: string) {
    super(message);
  }
}

/**
 * Create the free replacement Order for an approved REPLACEMENT damage claim. Idempotent per return
 * (Return.replacementOrderId is unique). The order: totalAmount 0, no payment/settlement/rewards, status PENDING so the seller
 * packs & ships it through the normal Pack flow, `packDeadline` = 4h, no auto-cancel deadline. Stock is decremented once.
 */
export async function createReplacementOrder(returnId: string) {
  const created = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM returns WHERE id = ${returnId} FOR UPDATE`;
    const ret = await tx.return.findUniqueOrThrow({
      where: { id: returnId },
      include: { order: { include: { items: true } }, product: true },
    });
    if (!ret.isDamageClaim || ret.resolution !== "REPLACEMENT") throw new ReplacementError("NOT_REPLACEMENT_CLAIM", "Not a replacement claim.");
    if (ret.replacementOrderId) return { order: await tx.order.findUniqueOrThrow({ where: { id: ret.replacementOrderId } }), ret, fresh: false };

    const parent = ret.order;
    const item = parent.items.find((i) => i.id === ret.orderItemId) ?? parent.items.find((i) => i.productId === ret.productId);
    if (!item) throw new ReplacementError("NO_ITEM", "The claimed item is no longer part of the order.");
    const qty = ret.quantity || 1;

    // Same stock handling as a normal order: take the units from stock (never below zero).
    const stock = await tx.product.updateMany({ where: { id: ret.productId, stockQty: { gte: qty } }, data: { stockQty: { decrement: qty } } });
    if (stock.count === 0) throw new ReplacementError("OUT_OF_STOCK", "Replacement item is out of stock.");

    const n = (await tx.order.count({ where: { parentOrderId: parent.id, isReplacement: true } })) + 1;
    const now = new Date();
    const order = await tx.order.create({
      data: {
        sellerId: parent.sellerId,
        userId: parent.userId,
        orderNumber: `REP-${parent.orderNumber}-${n}`,
        customerName: parent.customerName,
        customerEmail: parent.customerEmail,
        customerPhone: parent.customerPhone,
        customerCity: parent.customerCity,
        pincode: parent.pincode,
        shippingAddress: parent.shippingAddress,
        totalAmount: 0,
        status: OrderStatus.PENDING,
        isReplacement: true,
        parentOrderId: parent.id,
        packDeadline: new Date(now.getTime() + DAMAGE_SLA_HOURS * 3_600_000),
        cancellationDeadline: null, // never auto-cancelled / auto-refunded by the order SLA cron
        items: { create: [{ productId: ret.productId, variantId: item.variantId ?? null, quantity: qty, unitPrice: 0 }] },
      },
    });
    await tx.return.update({ where: { id: ret.id }, data: { replacementOrderId: order.id } });
    return { order, ret, fresh: true };
  });

  if (created.fresh) await notifyReplacementCreated(created.order, created.ret).catch((e: any) => console.warn(`[Replacement] notify failed: ${e?.message}`));
  return created.order;
}

async function notifyReplacementCreated(order: { id: string; orderNumber: string; sellerId: string; userId: string | null }, ret: any) {
  const productName = ret.product?.name || "item";
  await prisma.notification.create({
    data: {
      sellerId: order.sellerId,
      type: NotificationType.ORDER,
      title: `FREE REPLACEMENT to dispatch within ${DAMAGE_SLA_HOURS}h: #${order.orderNumber}`,
      body: `Damaged/defective claim on #${ret.order.orderNumber}. Pack and ship ${ret.quantity} x ${productName} within ${DAMAGE_SLA_HOURS} hours (Cikka's customer promise). This is a replacement order: no payout is generated for it.`,
      metadata: { returnId: ret.id, orderId: order.id, orderNumber: order.orderNumber, replacement: true, evidencePhotos: ret.evidencePhotos },
    },
  }).catch(() => {});
  try {
    const seller = await prisma.seller.findUnique({ where: { id: order.sellerId }, include: { onboarding: true } });
    const phone = seller?.phone || (seller?.onboarding as any)?.signatoryMobile;
    if (phone && (await sellerWantsWhatsapp(order.sellerId))) {
      await metaWhatsAppService.sendReturnRequestAlert({
        sellerPhone: phone,
        sellerName: seller?.businessName || undefined,
        orderNumber: order.orderNumber,
        productName: productName,
        reason: "FREE REPLACEMENT for a damaged/defective item - pack & dispatch",
        slaHours: DAMAGE_SLA_HOURS,
      });
    }
  } catch (e: any) {
    console.warn(`[Replacement] WhatsApp to seller failed: ${e?.message}`);
  }
  if (order.userId) {
    await createUserNotificationSafely({
      userId: order.userId,
      category: "orders",
      title: `Replacement on its way · #${ret.order.orderNumber}`,
      body: `Your free replacement for ${productName} is being prepared (order #${order.orderNumber}). We'll tell you when it ships.`,
      screen: "orders",
      params: { highlightOrderId: order.id, orderNumber: order.orderNumber },
      actionLabel: "Track Order",
      metadata: { type: "REPLACEMENT_CREATED", orderId: order.id, orderNumber: order.orderNumber, returnId: ret.id },
    });
  }
}
