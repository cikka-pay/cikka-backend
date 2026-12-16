import { prisma } from "../config/prisma";
import { OrderStatus } from "../generated/prisma/client";
import type { DbTx } from "./wallet.service";

/**
 * Reward Sovereignty Lock (per order).
 *
 * Mall rewards are credited to the Rewards Wallet right after payment and tracked per order in
 * OrderRewardGrant. While an order is "protected" (in transit, or delivered and still inside its
 * return window) its unconsumed grant is NOT freely withdrawable. Withdrawing more than the free
 * balance from the Rewards Wallet to the Main Account (acknowledged by the user) consumes protected
 * grants oldest-first and locks Return & Cancellation ONLY on the orders that were consumed
 * (Replacement / Exchange stays available). Withdrawals within the free balance lock nothing.
 * Spending Main Account balances never locks anything.
 */

/** Default return window, used when the per-product policy can't be resolved. One place only. */
export const RETURN_WINDOW_DAYS = 7;
const IN_TRANSIT: OrderStatus[] = [OrderStatus.PENDING, OrderStatus.PACKED, OrderStatus.SHIPPED];

export type ReturnPolicyKind = "RETURN" | "NO_RETURN" | "EXCHANGE_ONLY";

/**
 * THE return-policy parser (reward lock, return eligibility, exchange eligibility, order flags all use it).
 *  - NON_RETURNABLE / NO_RETURN / "No Return"        -> NO_RETURN (no return, no exchange)
 *  - EXCHANGE_ONLY / "7 Day Exchange" / Replacement  -> EXCHANGE_ONLY (no return; exchange allowed, `days` = exchange window)
 *  - "7_DAY_RETURN", "15-Day", empty                 -> RETURN (`days` null = default RETURN_WINDOW_DAYS)
 */
export function parseReturnPolicy(policy?: string | null): { kind: ReturnPolicyKind; days: number | null } {
  if (!policy || !String(policy).trim()) return { kind: "RETURN", days: null };
  const p = String(policy).toUpperCase().replace(/[\s-]+/g, "_");
  const digits = p.match(/(\d+)/);
  const days = digits ? Number(digits[1]) : null;
  const mentionsReturn = p.includes("RETURN");
  if (p.includes("NON_RETURN") || p.includes("NONRETURN") || p.includes("NO_RETURN") || (p.includes("NON") && mentionsReturn)) {
    return { kind: "NO_RETURN", days: 0 };
  }
  if ((p.includes("EXCHANGE") || p.includes("REPLACEMENT")) && !mentionsReturn) return { kind: "EXCHANGE_ONLY", days };
  return { kind: "RETURN", days };
}

/** Return-window days of one policy: 0 when it does not allow returns (NO_RETURN / EXCHANGE_ONLY); null if unspecified. */
export function returnPolicyToDays(policy?: string | null): number | null {
  const parsed = parseReturnPolicy(policy);
  if (parsed.kind !== "RETURN") return 0;
  return parsed.days;
}

/** Human label for the app, e.g. "7-day return", "Non-returnable", "Exchange only (7 days)". */
export function returnPolicyLabel(policy?: string | null): string {
  const parsed = parseReturnPolicy(policy);
  if (parsed.kind === "NO_RETURN") return "Non-returnable";
  if (parsed.kind === "EXCHANGE_ONLY") return `Exchange only (${parsed.days ?? RETURN_WINDOW_DAYS} days)`;
  return `${parsed.days ?? RETURN_WINDOW_DAYS}-day return`;
}

export interface OrderForWindow {
  items?: Array<{ product?: { returnPolicy?: string | null } | null }>;
}

/**
 * Return-window days of an order: the longest window among its products' return policies,
 * else RETURN_WINDOW_DAYS. 0 when no product allows returns. Pass an order loaded with
 * `items: { select: { product: { select: { returnPolicy } } } }`.
 */
export function getReturnWindowDays(order?: OrderForWindow | null): number {
  const days = (order?.items ?? [])
    .map((i) => returnPolicyToDays(i?.product?.returnPolicy))
    .filter((d): d is number => d !== null);
  if ((order?.items ?? []).length > 0 && days.length === 0) return RETURN_WINDOW_DAYS;
  return days.length ? Math.max(...days) : RETURN_WINDOW_DAYS;
}

export interface OrderForProtection extends OrderForWindow {
  status: OrderStatus;
  deliveredAt?: Date | null;
  updatedAt?: Date | null;
  rewardLockedAt?: Date | null;
}

/** Is this order's reward grant currently protected? (already-locked orders are not: returns are closed.) */
export function isOrderProtected(order: OrderForProtection, now = new Date()): boolean {
  if (order.rewardLockedAt) return false;
  if (IN_TRANSIT.includes(order.status)) return true;
  // EXCHANGE is a delivered order with an exchange in flight: same protection as DELIVERED.
  if (order.status !== OrderStatus.DELIVERED && order.status !== OrderStatus.EXCHANGE) return false;
  // No sliding updatedAt fallback (migration backfilled deliveredAt). Unknown delivery date: stay protected.
  const since = order.deliveredAt;
  if (!since) return true;
  return since.getTime() + getReturnWindowDays(order) * 86_400_000 >= now.getTime();
}

type Db = DbTx | typeof prisma;

export interface ProtectedGrant {
  grantId: string;
  orderId: string;
  orderNumber: string;
  unconsumedPoints: number;
  unconsumedCashPaise: number;
}

/** Return statuses that hold an order's rewards (flag 74): REQUESTED / APPROVED (not yet settled) non-exchange returns. */
export const OPEN_RETURN_STATUSES = ["REQUESTED", "APPROVED"] as const;

export interface GrantBuckets {
  /** Protected grants (consumable by a withdrawal with acknowledgement), oldest first. */
  protectedGrants: ProtectedGrant[];
  /** Unconsumed grants of orders with an open return: NOT withdrawable and NOT consumable. */
  held: { points: number; cashPaise: number; orders: Array<{ orderId: string; orderNumber: string }> };
}

/** Protected + held buckets of a user's ACTIVE, not-fully-consumed grants. */
export async function getGrantBuckets(userId: string, db: Db = prisma): Promise<GrantBuckets> {
  const grants = await db.orderRewardGrant.findMany({
    where: { userId, status: "ACTIVE" },
    orderBy: { createdAt: "asc" },
    include: {
      order: {
        select: {
          id: true, orderNumber: true, status: true, deliveredAt: true, updatedAt: true, rewardLockedAt: true,
          items: { select: { product: { select: { returnPolicy: true } } } },
          returns: { where: { isExchange: false, settledAt: null, status: { in: [...OPEN_RETURN_STATUSES] as any } }, select: { id: true }, take: 1 },
        },
      },
    },
  });
  const now = new Date();
  const out: GrantBuckets = { protectedGrants: [], held: { points: 0, cashPaise: 0, orders: [] } };
  for (const g of grants) {
    const order: any = g.order;
    if (!order) continue;
    const pts = Math.max(0, g.ptsGranted - g.ptsConsumed);
    const cash = Math.max(0, g.cashPaiseGranted - g.cashPaiseConsumed);
    if (pts <= 0 && cash <= 0) continue;
    if (Array.isArray(order.returns) && order.returns.length > 0) {
      out.held.points += pts;
      out.held.cashPaise += cash;
      out.held.orders.push({ orderId: g.orderId, orderNumber: order.orderNumber });
      continue;
    }
    if (!isOrderProtected(order as OrderForProtection, now)) continue;
    out.protectedGrants.push({ grantId: g.id, orderId: g.orderId, orderNumber: order.orderNumber, unconsumedPoints: pts, unconsumedCashPaise: cash });
  }
  return out;
}

/** Protected, ACTIVE, not-fully-consumed grants of a user, oldest order first (FIFO). Orders with an open return are excluded. */
export async function getProtectedGrants(userId: string, db: Db = prisma): Promise<ProtectedGrant[]> {
  return (await getGrantBuckets(userId, db)).protectedGrants;
}

export type RewardCurrency = "POINTS" | "CASH";

export interface WithdrawPlan {
  freeWithdrawable: number;
  /** Portion of the amount that eats into protected grants (0 when within free balance). */
  excess: number;
  /** Orders whose grants are consumed, oldest first. `amount` is points or paise by currency. */
  consumption: Array<{ grantId: string; orderId: string; orderNumber: string; amount: number }>;
}

/** Pure planner: free balance first, then protected grants FIFO. `heldTotal` (open-return grants) is never withdrawable. */
export function planWithdrawal(
  currency: RewardCurrency,
  amount: number,
  walletBalance: number,
  grants: ProtectedGrant[],
  heldTotal = 0
): WithdrawPlan {
  const protectedTotal = grants.reduce((s, g) => s + (currency === "POINTS" ? g.unconsumedPoints : g.unconsumedCashPaise), 0);
  const free = Math.max(0, walletBalance - protectedTotal - heldTotal);
  let excess = Math.max(0, amount - free);
  const consumption: WithdrawPlan["consumption"] = [];
  for (const g of grants) {
    if (excess <= 0) break;
    const avail = currency === "POINTS" ? g.unconsumedPoints : g.unconsumedCashPaise;
    const take = Math.min(avail, excess);
    if (take <= 0) continue;
    consumption.push({ grantId: g.grantId, orderId: g.orderId, orderNumber: g.orderNumber, amount: take });
    excess -= take;
  }
  return { freeWithdrawable: free, excess: Math.max(0, amount - free), consumption };
}

/** free withdrawable = wallet balance - unconsumed grants of protected orders - grants held by open returns (never below 0). */
export async function getFreeWithdrawable(
  userId: string,
  wallet: { ciPoints: number; cashPaise: number },
  db: Db = prisma
): Promise<{ ciPoints: number; cashPaise: number }> {
  const { protectedGrants, held } = await getGrantBuckets(userId, db);
  const pts = protectedGrants.reduce((s, g) => s + g.unconsumedPoints, 0) + held.points;
  const cash = protectedGrants.reduce((s, g) => s + g.unconsumedCashPaise, 0) + held.cashPaise;
  return { ciPoints: Math.max(0, wallet.ciPoints - pts), cashPaise: Math.max(0, wallet.cashPaise - cash) };
}

/** Thrown when a withdrawal would touch rewards held by an open return (flag 74). withdrawToMain maps it to a 422 INSUFFICIENT_BALANCE. */
export class RewardHeldForReturnError extends Error {
  code = "REWARD_HELD_FOR_RETURN" as const;
  constructor(message = "These rewards are held while a return is open for the order and can't be withdrawn yet.", public orderNumbers: string[] = []) {
    super(message);
  }
}

/**
 * Consume the planned grants and lock ONLY those orders. Must run inside the withdrawal
 * transaction: a failure here fails the whole withdrawal (flag 59). Locks each order row and refuses
 * to consume a grant whose order has an open return (closes the race with a concurrent return request),
 * and only consumes ACTIVE grants.
 */
export async function consumeGrantsAndLock(
  tx: DbTx,
  currency: RewardCurrency,
  consumption: WithdrawPlan["consumption"]
): Promise<string[]> {
  const locked: string[] = [];
  for (const c of consumption) {
    if (typeof (tx as any).$queryRaw === "function") {
      await (tx as any).$queryRaw`SELECT id FROM orders WHERE id = ${c.orderId} FOR UPDATE`;
    }
    const open = await tx.return.count({
      where: { orderId: c.orderId, isExchange: false, settledAt: null, status: { in: [...OPEN_RETURN_STATUSES] as any } },
    });
    if (open > 0) throw new RewardHeldForReturnError(undefined, [c.orderNumber]);
    const upd = await tx.orderRewardGrant.updateMany({
      where: { id: c.grantId, status: "ACTIVE" },
      data: currency === "POINTS" ? { ptsConsumed: { increment: c.amount } } : { cashPaiseConsumed: { increment: c.amount } },
    });
    if (upd.count !== 1) throw new Error(`Reward grant for order #${c.orderNumber} is no longer active; retry the withdrawal.`);
    await tx.order.updateMany({ where: { id: c.orderId, rewardLockedAt: null }, data: { rewardLockedAt: new Date() } });
    locked.push(c.orderNumber);
  }
  return locked;
}

/** Remaining (unconsumed) grant of an order, or null when there is none / it was reversed. */
export async function getUnconsumedGrant(orderId: string, db: Db = prisma) {
  const g = await db.orderRewardGrant.findUnique({ where: { orderId } });
  if (!g || g.status !== "ACTIVE") return null;
  return {
    grantId: g.id,
    userId: g.userId,
    orderId: g.orderId,
    points: Math.max(0, g.ptsGranted - g.ptsConsumed),
    cashPaise: Math.max(0, g.cashPaiseGranted - g.cashPaiseConsumed),
    ptsGranted: g.ptsGranted,
    cashPaiseGranted: g.cashPaiseGranted,
    ptsConsumed: g.ptsConsumed,
    cashPaiseConsumed: g.cashPaiseConsumed,
  };
}

const ZERO_RELEASE = { points: 0, cashPaise: 0, consumedPoints: 0, consumedCashPaise: 0 };

async function lockWalletRow(tx: any, userId: string) {
  if (typeof tx?.$queryRaw === "function") {
    await tx.$queryRaw`SELECT id FROM user_wallets WHERE "userId" = ${userId} FOR UPDATE`;
  }
}

/**
 * Mark an order's grant REVERSED (cancel / RTO / final return) and report what was still untouched: the caller
 * claws exactly that back from the Rewards Wallet. Consumed amounts already left the wallet (moved to Main) and
 * are NOT included; they are recorded as ptsUnrecovered / cashPaiseUnrecovered and logged [ALERT] (flag 74).
 * Locks the wallet row first (same order as withdrawToMain: wallet, then grant) and is idempotent.
 */
export async function releaseGrantOnReversal(
  orderId: string,
  tx: DbTx | typeof prisma = prisma
): Promise<{ points: number; cashPaise: number; consumedPoints: number; consumedCashPaise: number }> {
  const g0 = await tx.orderRewardGrant.findUnique({ where: { orderId } });
  if (!g0 || g0.status !== "ACTIVE") return { ...ZERO_RELEASE };
  await lockWalletRow(tx, g0.userId);
  const g = await tx.orderRewardGrant.findUnique({ where: { orderId } });
  if (!g || g.status !== "ACTIVE") return { ...ZERO_RELEASE };
  const flipped = await tx.orderRewardGrant.updateMany({
    where: { id: g.id, status: "ACTIVE" },
    data: {
      status: "REVERSED",
      reversedAt: new Date(),
      // Already moved to Main by a withdrawal: cannot be clawed back from the Rewards Wallet. Recorded, never forgiven.
      ...(g.ptsConsumed > 0 || g.cashPaiseConsumed > 0
        ? { ptsUnrecovered: { increment: g.ptsConsumed }, cashPaiseUnrecovered: { increment: g.cashPaiseConsumed } }
        : {}),
    },
  });
  if (flipped.count !== 1) return { ...ZERO_RELEASE };
  if (g.ptsConsumed > 0 || g.cashPaiseConsumed > 0) {
    console.error(
      `[RewardGrant][ALERT] order ${orderId} reversed after its rewards were withdrawn to Main: ${g.ptsConsumed} pts / ${g.cashPaiseConsumed} paise unrecovered (recorded on grant).`
    );
  }
  return {
    points: Math.max(0, g.ptsGranted - g.ptsConsumed),
    cashPaise: Math.max(0, g.cashPaiseGranted - g.cashPaiseConsumed),
    consumedPoints: g.ptsConsumed,
    consumedCashPaise: g.cashPaiseConsumed,
  };
}

/** Pure: proportional part (num/den) of an amount, rounded down; the whole thing when num >= den. */
export function proportionalPart(amount: number, num: number, den: number): number {
  if (amount <= 0 || num <= 0 || den <= 0) return 0;
  if (num >= den) return amount;
  return Math.floor((amount * num) / den);
}

/**
 * Partial reversal (per-item return, flag 67): take the proportional `num/den` share (returned value / remaining
 * value of the order) of the UNCONSUMED grant. The grant's granted fields shrink by what is clawed back, so
 * `granted - consumed` stays the true remaining amount. When num >= den this is the full release (status REVERSED).
 */
export async function releaseGrantPortion(
  orderId: string,
  num: number,
  den: number,
  tx: DbTx | typeof prisma = prisma
): Promise<{ points: number; cashPaise: number; consumedPoints: number; consumedCashPaise: number; full: boolean }> {
  if (num >= den) return { ...(await releaseGrantOnReversal(orderId, tx)), full: true };
  const g0 = await tx.orderRewardGrant.findUnique({ where: { orderId } });
  if (!g0 || g0.status !== "ACTIVE") return { ...ZERO_RELEASE, full: false };
  await lockWalletRow(tx, g0.userId);
  const g = await tx.orderRewardGrant.findUnique({ where: { orderId } });
  if (!g || g.status !== "ACTIVE") return { ...ZERO_RELEASE, full: false };
  const points = proportionalPart(Math.max(0, g.ptsGranted - g.ptsConsumed), num, den);
  const cashPaise = proportionalPart(Math.max(0, g.cashPaiseGranted - g.cashPaiseConsumed), num, den);
  if (points > 0 || cashPaise > 0) {
    const upd = await tx.orderRewardGrant.updateMany({
      where: { id: g.id, status: "ACTIVE", ptsGranted: g.ptsGranted, cashPaiseGranted: g.cashPaiseGranted },
      data: { ptsGranted: { decrement: points }, cashPaiseGranted: { decrement: cashPaise } },
    });
    if (upd.count !== 1) throw new Error("Reward grant changed concurrently; retry.");
  }
  return { points, cashPaise, consumedPoints: 0, consumedCashPaise: 0, full: false };
}

/**
 * Split a payment's credited rewards across its (non-cancelled) Mall orders by order value and
 * record one OrderRewardGrant per order. Idempotent (grants are upserted per order; amounts of an
 * existing grant are not changed so a retried job can't inflate them).
 */
export async function recordOrderRewardGrants(params: {
  userId: string;
  razorpayOrderId: string;
  points: number;
  cashPaise: number;
}): Promise<number> {
  const { userId, razorpayOrderId, points, cashPaise } = params;
  if (points <= 0 && cashPaise <= 0) return 0;
  const orders = await prisma.order.findMany({
    where: {
      status: { not: OrderStatus.CANCELLED },
      OR: [{ orderNumber: razorpayOrderId }, { orderNumber: { startsWith: `${razorpayOrderId}-` } }],
    },
    select: { id: true, totalAmount: true },
    orderBy: { createdAt: "asc" },
  });
  if (!orders.length) return 0;
  const total = orders.reduce((s, o) => s + Number(o.totalAmount || 0), 0);
  let ptsLeft = points;
  let cashLeft = cashPaise;
  for (let i = 0; i < orders.length; i++) {
    const last = i === orders.length - 1;
    const w = total > 0 ? Number(orders[i].totalAmount || 0) / total : 1 / orders.length;
    const pts = last ? ptsLeft : Math.min(ptsLeft, Math.round(points * w));
    const cash = last ? cashLeft : Math.min(cashLeft, Math.round(cashPaise * w));
    ptsLeft -= pts;
    cashLeft -= cash;
    await prisma.orderRewardGrant.upsert({
      where: { orderId: orders[i].id },
      create: { userId, orderId: orders[i].id, ptsGranted: pts, cashPaiseGranted: cash },
      update: {},
    });
  }
  return orders.length;
}

export const REWARD_LOCKED_ERROR = {
  code: "REWARD_LOCKED",
  error:
    "Return & cancellation are locked for this order because its rewards were withdrawn to your Main Account while it was in transit / in its return window. Replacement & warranty are still available.",
};
