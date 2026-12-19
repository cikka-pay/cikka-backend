import { OrderStatus } from "../generated/prisma/client";
import { RETURN_WINDOW_DAYS, parseReturnPolicy, returnPolicyLabel } from "./orderRewardLock.service";
import { availableReturnQty } from "./returnMath";

/** Damaged / defective claims: always allowed within this many days of delivery (even for NON_RETURNABLE products). */
export const DAMAGE_CLAIM_WINDOW_DAYS = 7;
/** Seller / ops decision + replacement dispatch promise for a damage claim. */
export const DAMAGE_CLAIM_SLA_HOURS = 4;

/** Hard cap of exchanges per order. */
export const MAX_EXCHANGES_PER_ORDER = 2;

export interface EligibilityOrder {
  status: OrderStatus | string;
  deliveredAt?: Date | null;
  rewardLockedAt?: Date | null;
  isPointsRedemption?: boolean | null;
  /** Free damage-claim replacement order: no payment, nothing to refund, so it can't be returned / exchanged. */
  isReplacement?: boolean | null;
  /** Items (already narrowed to the product being returned when a productId was given). */
  items?: Array<{ product?: { returnPolicy?: string | null } | null }>;
}

export type Eligibility =
  | { ok: true; windowDays: number; deadline: Date | null }
  | { ok: false; httpStatus: number; code: string; error: string };

/** Per order-line quantities used for per-item return checks. */
export interface ItemReturnState {
  quantity: number;
  returnedQty?: number | null;
  /** Units in an open (REQUESTED / APPROVED not yet applied) return. */
  openQty?: number;
}

const fail = (httpStatus: number, code: string, error: string): Eligibility => ({ ok: false, httpStatus, code, error });
const DAY = 86_400_000;

/** Order is DELIVERED (EXCHANGE is the legacy "delivered, exchange in flight" status and counts as delivered). */
const isDeliveredLike = (status: string) => status === OrderStatus.DELIVERED || status === OrderStatus.EXCHANGE;

/**
 * Customer return of ONE order line: DELIVERED, policy allows returns (NON_RETURNABLE / NO_RETURN / EXCHANGE_ONLY do not),
 * inside the window counted from deliveredAt (no sliding fallback), not reward-locked, units still returnable.
 */
export function evaluateReturnEligibility(
  order: EligibilityOrder,
  opts: { hasActiveReturn?: boolean; item?: ItemReturnState; quantity?: number; now?: Date }
): Eligibility {
  const now = opts.now ?? new Date();
  if (order.isPointsRedemption) {
    return fail(400, "C_CART_NO_RETURN", "Products redeemed with CI Points (C-Cart) can't be returned or exchanged.");
  }
  if (order.isReplacement) {
    return fail(400, "REPLACEMENT_NO_RETURN", "This is a free replacement order. If it has a problem, please contact Cikka support.");
  }
  if (!isDeliveredLike(order.status as string)) {
    const early = ([OrderStatus.PENDING, OrderStatus.PACKED, OrderStatus.SHIPPED] as string[]).includes(order.status as string);
    return fail(
      400,
      early ? "RETURN_USE_CANCEL" : "RETURN_NOT_DELIVERED",
      early
        ? "This order has not been delivered yet. Cancel it before dispatch, or refuse the delivery. Returns open only after delivery."
        : `Returns are only possible for delivered orders (this order is ${order.status}).`
    );
  }
  if (order.rewardLockedAt) {
    return fail(403, "REWARD_LOCKED", "Return & cancellation are locked for this order because its rewards were withdrawn to your Main Account while it was in transit / in its return window. Replacement & warranty are still available.");
  }
  if (opts.hasActiveReturn) {
    return fail(409, "RETURN_ALREADY_OPEN", "A return request already exists for this item.");
  }
  if (opts.item) {
    const avail = availableReturnQty(opts.item, opts.item.openQty ?? 0);
    const want = opts.quantity ?? 1;
    if (!Number.isInteger(want) || want < 1) return fail(400, "RETURN_QTY_INVALID", "Return quantity must be a whole number of at least 1.");
    if (avail <= 0) {
      return (opts.item.openQty ?? 0) > 0
        ? fail(409, "RETURN_ALREADY_OPEN", "A return request already exists for this item.")
        : fail(409, "RETURN_ALREADY_RETURNED", "All units of this item have already been returned.");
    }
    if (want > avail) return fail(409, "RETURN_QTY_EXCEEDED", `Only ${avail} unit(s) of this item can still be returned.`);
  }
  const parsed = (order.items ?? []).map((i) => parseReturnPolicy(i?.product?.returnPolicy));
  const returnable = parsed.filter((p) => p.kind === "RETURN");
  if (parsed.length > 0 && returnable.length === 0) {
    return fail(400, "RETURN_NOT_ALLOWED", "The seller's policy for this product does not allow returns.");
  }
  const days = returnable.map((p) => p.days).filter((d): d is number => d !== null && d > 0);
  const windowDays = days.length ? Math.max(...days) : RETURN_WINDOW_DAYS;
  if (!order.deliveredAt) {
    return fail(409, "DELIVERY_DATE_MISSING", "This order has no recorded delivery date yet, so the return window can't be checked. Please contact support.");
  }
  const deadline = new Date(order.deliveredAt.getTime() + windowDays * DAY);
  if (now.getTime() > deadline.getTime()) {
    return fail(400, "RETURN_WINDOW_CLOSED", `The ${windowDays}-day return window for this order has closed.`);
  }
  return { ok: true, windowDays, deadline };
}

/** Exchange: DELIVERED, inside the window, seller policy allows it (EXCHANGE_ONLY does, NO_RETURN does not), fewer than 2 used. Allowed when reward-locked. */
export function evaluateExchangeEligibility(
  order: EligibilityOrder & { exchangeCount?: number | null },
  opts: { now?: Date } = {}
): Eligibility {
  const now = opts.now ?? new Date();
  if (order.isPointsRedemption) {
    return fail(400, "C_CART_NO_RETURN", "Products redeemed with CI Points (C-Cart) can't be returned or exchanged.");
  }
  if (order.isReplacement) {
    return fail(400, "REPLACEMENT_NO_RETURN", "This is a free replacement order and can't be exchanged.");
  }
  if (!isDeliveredLike(order.status as string)) {
    return fail(400, "EXCHANGE_NOT_DELIVERED", `Exchanges are only possible for delivered orders (this order is ${order.status}).`);
  }
  if ((order.exchangeCount ?? 0) >= MAX_EXCHANGES_PER_ORDER) {
    return fail(409, "EXCHANGE_LIMIT_REACHED", `This order has already been exchanged ${MAX_EXCHANGES_PER_ORDER} times (the maximum).`);
  }
  // No separate exchangePolicy column exists: returnPolicy is the seller's policy. NON_RETURNABLE / NO_RETURN = no exchange.
  const parsed = (order.items ?? []).map((i) => parseReturnPolicy(i?.product?.returnPolicy));
  const allowed = parsed.filter((p) => p.kind !== "NO_RETURN");
  if (parsed.length > 0 && allowed.length === 0) {
    return fail(400, "EXCHANGE_NOT_ALLOWED", "The seller's policy for this product does not allow exchanges.");
  }
  const days = allowed.map((p) => p.days).filter((d): d is number => d !== null && d > 0);
  const windowDays = days.length ? Math.max(...days) : RETURN_WINDOW_DAYS;
  if (!order.deliveredAt) {
    return fail(409, "DELIVERY_DATE_MISSING", "This order has no recorded delivery date yet, so the exchange window can't be checked. Please contact support.");
  }
  const deadline = new Date(order.deliveredAt.getTime() + windowDays * DAY);
  if (now.getTime() > deadline.getTime()) {
    return fail(400, "EXCHANGE_WINDOW_CLOSED", `The ${windowDays}-day exchange window for this order has closed.`);
  }
  return { ok: true, windowDays, deadline };
}

/**
 * Damaged / defective claim of ONE order line. Differences from a normal return (documented in DAMAGE_CLAIMS.md):
 *  - allowed for NON_RETURNABLE / NO_RETURN / EXCHANGE_ONLY products too (window = the product's return window, else 7 days);
 *  - a reward-locked order may still claim a REPLACEMENT (the lock message promises replacement stays available), never a REFUND;
 *  - C-Cart (points) orders and free replacement orders stay blocked.
 */
export function evaluateDamageClaimEligibility(
  order: EligibilityOrder,
  opts: { resolution?: string | null; item?: ItemReturnState; quantity?: number; now?: Date }
): Eligibility {
  const now = opts.now ?? new Date();
  if (order.isPointsRedemption) {
    return fail(400, "C_CART_NO_RETURN", "Products redeemed with CI Points (C-Cart) can't be returned or exchanged.");
  }
  if (order.isReplacement) {
    return fail(400, "REPLACEMENT_NO_RETURN", "This is a free replacement order. If it has a problem, please contact Cikka support.");
  }
  if (!isDeliveredLike(order.status as string)) {
    return fail(400, "RETURN_NOT_DELIVERED", `Damage claims are only possible for delivered orders (this order is ${order.status}).`);
  }
  if (order.rewardLockedAt && opts.resolution !== "REPLACEMENT") {
    return fail(403, "REWARD_LOCKED", "A refund isn't available for this order because its rewards were withdrawn. You can still choose a free replacement.");
  }
  if (opts.item) {
    const avail = availableReturnQty(opts.item, opts.item.openQty ?? 0);
    const want = opts.quantity ?? 1;
    if (!Number.isInteger(want) || want < 1) return fail(400, "RETURN_QTY_INVALID", "Quantity must be a whole number of at least 1.");
    if (avail <= 0) {
      return (opts.item.openQty ?? 0) > 0
        ? fail(409, "RETURN_ALREADY_OPEN", "A claim already exists for this item.")
        : fail(409, "RETURN_ALREADY_RETURNED", "All units of this item have already been returned or replaced.");
    }
    if (want > avail) return fail(409, "RETURN_QTY_EXCEEDED", `Only ${avail} unit(s) of this item can still be claimed.`);
  }
  if (!order.deliveredAt) {
    return fail(409, "DELIVERY_DATE_MISSING", "This order has no recorded delivery date yet. Please contact support.");
  }
  const parsed = (order.items ?? []).map((i) => parseReturnPolicy(i?.product?.returnPolicy));
  const days = parsed.filter((p) => p.kind === "RETURN").map((p) => p.days).filter((d): d is number => d !== null && d > 0);
  const windowDays = days.length ? Math.max(...days) : DAMAGE_CLAIM_WINDOW_DAYS;
  const deadline = new Date(order.deliveredAt.getTime() + windowDays * DAY);
  if (now.getTime() > deadline.getTime()) {
    return fail(400, "CLAIM_WINDOW_EXPIRED", `The ${windowDays}-day window to report a damaged or defective item has closed.`);
  }
  return { ok: true, windowDays, deadline };
}

export interface ItemFlags {
  canReportDamage: boolean;
  canReturn: boolean;
  canExchange: boolean;
  returnWindowEnded: boolean;
  returnWindowEndsAt: string | null;
  returnPolicy: string;
  returnCode: string | null;
  exchangeCode: string | null;
}

/** Per-item action flags for the order list / detail (pure). `item.product.returnPolicy` required. */
export function buildItemFlags(
  order: EligibilityOrder & { exchangeCount?: number | null },
  item: ItemReturnState & { product?: { returnPolicy?: string | null } | null },
  now = new Date()
): ItemFlags {
  const narrowed = { ...order, items: [{ product: item.product ?? null }] };
  const ret = evaluateReturnEligibility(narrowed, { item, now });
  const ex = evaluateExchangeEligibility(narrowed, { now });
  const policy = parseReturnPolicy(item.product?.returnPolicy);
  const windowDays = policy.kind === "RETURN" ? policy.days ?? RETURN_WINDOW_DAYS : policy.kind === "EXCHANGE_ONLY" ? policy.days ?? RETURN_WINDOW_DAYS : 0;
  const endsAt = order.deliveredAt && windowDays > 0 ? new Date(order.deliveredAt.getTime() + windowDays * DAY) : null;
  const deliveredLike = isDeliveredLike(order.status as string);
  const dmg = evaluateDamageClaimEligibility(narrowed, { item, now, resolution: "REPLACEMENT" });
  return {
    canReportDamage: dmg.ok,
    canReturn: ret.ok,
    canExchange: ex.ok,
    returnWindowEnded: deliveredLike && (policy.kind === "NO_RETURN" || (endsAt ? now.getTime() > endsAt.getTime() : false)),
    returnWindowEndsAt: endsAt ? endsAt.toISOString() : null,
    returnPolicy: returnPolicyLabel(item.product?.returnPolicy),
    returnCode: ret.ok ? null : ret.code,
    exchangeCode: ex.ok ? null : ex.code,
  };
}

/**
 * Real cash the buyer paid for the order: stored order total minus the Mall cashback discount used.
 * Never derived from client input. Returns rupees (2dp).
 */
export function computeCashRefundRupees(totalAmount: number | string, cashbackUsedRupees: number): number {
  const total = Number(totalAmount);
  const cb = Math.max(0, Number(cashbackUsedRupees) || 0);
  if (!Number.isFinite(total) || total <= 0) return 0;
  return Math.max(0, Math.round((total - cb) * 100) / 100);
}
