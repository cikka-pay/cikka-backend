import crypto from "crypto";
import { prisma } from "../config/prisma";
import {
  BbpsTxnStatus,
  OrderStatus,
  ReferralRewardStatus,
  ReferralTriggerType,
  WalletTxType,
} from "../generated/prisma/client";
import type { Prisma } from "../generated/prisma/client";
import { applyEntryTx } from "./wallet.service";
import { getReturnWindowDays } from "./orderRewardLock.service";
import {
  REFERRAL_MIN_PAY_RUPEES,
  checkoutRefOf,
  decideMallHold,
  sharedPhoneReason,
  tierPoints as ruleTierPoints,
  type MallOrderLite,
} from "./referralRules";
import { notifyReferral } from "./notificationTriggers.service";

/**
 * Referral engine (A = referrer, B = referee). Contract: REWARDS_WALLET_CONTRACT.md "Referral".
 *
 * TIER RULE (spec: "N-th successful referral", no burned slots): the value of a reward is
 * tierPoints(k + 1) where k = A's rewards that currently occupy a tier = PENDING_HOLD + RELEASED
 * (not reversed). Reversed rows of ANY kind (VOID, or REVERSED after release) never count, so a
 * refund/return frees the tier for later referrals. The value is recomputed at RELEASE time from the
 * count of RELEASED rows (+1); the slot reserved at creation (FOR UPDATE on the referrer) only fixes
 * ordering and the provisional value.
 * One ACTIVE (non-VOID) reward per referee (partial unique index). A hold reversed before release
 * becomes VOID (audit row) so a later qualifying txn can create a fresh one; a RELEASED reward that
 * is later reversed stays REVERSED and that referee is dead (no re-trigger).
 * Release and reversal change status and the wallet ledger in ONE transaction.
 */
export const REFERRAL_MIN_BILL_RUPEES = REFERRAL_MIN_PAY_RUPEES; // single constant lives in referralRules

const S = ReferralRewardStatus;
/** Statuses that make a referee "used" (VOID rows do not). Mirrors the partial unique index. */
const ACTIVE_STATUSES = [S.PENDING_HOLD, S.RELEASED, S.REVERSED];
/** Statuses that occupy a tier slot for the referrer. */
const SLOT_STATUSES = [S.PENDING_HOLD, S.RELEASED];

/** Tier amounts come from referralRules.tierPoints (300 / 200 / 50): the single source. */
export const tierPoints = ruleTierPoints;

/** Tier slot for a new/released reward given how many rewards currently occupy a tier. */
export function nextSlot(occupiedCount: number): number {
  return Math.max(0, occupiedCount) + 1;
}

/**
 * The ONE amount rule: BBPS bill amount (billAmount only, never amountPaid / convenience fees).
 * null / 0 / NaN = missing = does not qualify. >= 250 qualifies (249.99 no).
 */
export function meetsReferralBillThreshold(billAmount: unknown): boolean {
  if (billAmount === null || billAmount === undefined) return false;
  const n = Number(billAmount);
  return Number.isFinite(n) && n > 0 && n >= REFERRAL_MIN_BILL_RUPEES;
}

/** ONE predicate for "real-money Mall order" (used by onMallOrdersPaid, the sweep query and the create guard). */
export const NON_REAL_ORDER_PREFIXES = ["ORD-RW-", "CIKKA-BYPASS-", "REP-"] as const;
export function isRealMoneyMallOrder(o: {
  userId?: string | null;
  status: string;
  isPointsRedemption?: boolean | null;
  isReplacement?: boolean | null;
  orderNumber: string;
  customerName?: string | null;
}): boolean {
  if (!o.userId) return false;
  if (o.isReplacement) return false;
  if (o.status === OrderStatus.CANCELLED || o.status === OrderStatus.RETURNED) return false;
  if (o.isPointsRedemption) return false;
  if (NON_REAL_ORDER_PREFIXES.some((p) => String(o.orderNumber || "").startsWith(p))) return false;
  if (String(o.customerName || "").includes("RDM-")) return false;
  return true;
}

/** Prisma where-fragment equivalent of isRealMoneyMallOrder (keep the two in sync; a test checks parity). */
export function realMoneyMallOrderWhere(): Prisma.OrderWhereInput {
  return {
    userId: { not: null },
    isPointsRedemption: false,
    isReplacement: false,
    status: { notIn: [OrderStatus.CANCELLED, OrderStatus.RETURNED] },
    NOT: [
      ...NON_REAL_ORDER_PREFIXES.map((p) => ({ orderNumber: { startsWith: p } })),
      { customerName: { contains: "RDM-" } },
    ],
  };
}

/* ───────────── abuse checks (pure) ───────────── */

export interface SignupFingerprint { deviceId?: string | null; ip?: string | null; createdAt?: Date | null }
export type AbuseVerdict = "BLOCK" | "REVIEW" | "OK";

function normIp(ip?: string | null): string | null {
  const v = String(ip || "").trim().replace(/^::ffff:/i, "");
  return v || null;
}

/** Loopback / private / CGNAT / env-listed values are proxy or shared addresses: never a signal. */
export function isSharedOrProxyIp(ipRaw?: string | null): boolean {
  const ip = normIp(ipRaw);
  if (!ip) return true;
  const extra = (process.env.REFERRAL_SHARED_IPS || "").split(",").map((x) => x.trim()).filter(Boolean);
  if (extra.includes(ip)) return true;
  if (ip === "::1" || ip.startsWith("fc") || ip.startsWith("fd") || ip.startsWith("fe80")) return true;
  const m = ip.match(/^(\d+)\.(\d+)\.\d+\.\d+$/);
  if (!m) return false;
  const a = Number(m[1]); const b = Number(m[2]);
  return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

function subnet(ip: string): string {
  const v4 = ip.match(/^(\d+\.\d+\.\d+)\.\d+$/);
  return v4 ? v4[1] : ip.split(":").slice(0, 4).join(":");
}

export const ABUSE_SAME_SUBNET_WINDOW_MS = 10 * 60_000;

/** Velocity limits (per 24 h) that make mass fake accounts expensive. Tunable through env. */
const num = (v: string | undefined, d: number) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };
export const REFERRER_MAX_NEW_REFEREES_PER_DAY = () => num(process.env.REFERRAL_MAX_NEW_PER_REFERRER_DAY, 5);
export const MAX_SIGNUPS_PER_IP_PER_DAY = () => num(process.env.REFERRAL_MAX_SIGNUPS_PER_IP_DAY, 4);

/** Pure decision for the velocity rules (unit tested). */
export function velocityVerdict(referrerNewToday: number, sameIpSignupsToday: number, ipIsReal: boolean): "OK" | "REFERRER_VELOCITY" | "IP_VELOCITY" {
  if (referrerNewToday >= REFERRER_MAX_NEW_REFEREES_PER_DAY()) return "REFERRER_VELOCITY";
  if (ipIsReal && sameIpSignupsToday >= MAX_SIGNUPS_PER_IP_PER_DAY()) return "IP_VELOCITY";
  return "OK";
}

/**
 * Device ids decide: same device id => BLOCK; both present and different => OK (IP ignored).
 * IP is only a weak signal: it never blocks on its own. Without device ids on either side, BLOCK only
 * when both IPs are real public addresses in the same /24 AND the accounts were created within
 * minutes of each other; any other same-IP / same-/24 match is REVIEW (logged, allowed).
 */
export function assessReferralAbuse(b: SignupFingerprint, a: SignupFingerprint): AbuseVerdict {
  if (b.deviceId && a.deviceId) return b.deviceId === a.deviceId ? "BLOCK" : "OK";
  const ipB = normIp(b.ip); const ipA = normIp(a.ip);
  if (!ipB || !ipA || isSharedOrProxyIp(ipB) || isSharedOrProxyIp(ipA)) return "OK";
  const sameIp = ipB === ipA;
  if (!sameIp && subnet(ipB) !== subnet(ipA)) return "OK";
  const deviceless = !b.deviceId && !a.deviceId;
  const close = b.createdAt && a.createdAt && Math.abs(b.createdAt.getTime() - a.createdAt.getTime()) <= ABUSE_SAME_SUBNET_WINDOW_MS;
  return deviceless && close ? "BLOCK" : "REVIEW";
}

/** True if B would sit above A in A's referral chain (A<->B or transitive, up to maxDepth hops). */
export async function createsReferralCycle(
  refereeId: string,
  referrerId: string,
  parentOf: (userId: string) => Promise<string | null>,
  maxDepth = 5,
): Promise<boolean> {
  let cur: string | null = referrerId;
  for (let i = 0; i < maxDepth && cur; i++) {
    if (cur === refereeId) return true;
    cur = await parentOf(cur);
  }
  return cur === refereeId;
}

/* ───────────── codes ───────────── */

/** Returns the user's real referral code, generating a collision-safe one if missing. */
export async function ensureReferralCode(userId: string): Promise<string | null> {
  if (!userId) return null;
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, referralCode: true } });
  if (!u) return null;
  if (u.referralCode) return u.referralCode;
  const candidates = [
    `CI${u.id.slice(-6).toUpperCase()}`,
    ...Array.from({ length: 4 }, () => `CI${crypto.randomBytes(4).toString("hex").toUpperCase()}`),
  ];
  for (const code of candidates) {
    const updated = await prisma.user
      .update({ where: { id: u.id }, data: { referralCode: code }, select: { referralCode: true } })
      .catch(() => null); // unique violation -> try the next candidate
    if (updated?.referralCode) return updated.referralCode;
  }
  return null;
}

/** Exact referralCode match only. Ambiguous (collision) codes resolve to null. */
export async function findReferrerByCode(codeRaw: string): Promise<{ id: string; signupDeviceId: string | null; signupIp: string | null; createdAt: Date | null; phone?: string | null; alternatePhone?: string | null } | null> {
  const code = String(codeRaw || "").trim().toUpperCase();
  if (!code) return null;
  const rows = await prisma.user.findMany({
    where: { referralCode: code },
    select: { id: true, signupDeviceId: true, signupIp: true, createdAt: true, phone: true, alternatePhone: true },
    take: 2,
  });
  return rows.length === 1 ? rows[0] : null;
}

export type ReferralApplyStatus = "APPLIED" | "INVALID" | "SELF" | "NOT_ELIGIBLE" | "ALREADY_REFERRED" | "SUSPECTED_ABUSE";

/** New-user gate: B has never paid a bill, shopped on Mall, or completed their profile. */
export async function isNewUserForReferral(userId: string): Promise<boolean> {
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { profileCompletedAt: true } });
  if (!u || u.profileCompletedAt) return false;
  const [bills, orders] = await Promise.all([
    prisma.bbpsTransaction.count({ where: { userId, status: { not: BbpsTxnStatus.FAILED } } }),
    prisma.order.count({ where: { userId } }),
  ]);
  return bills === 0 && orders === 0;
}

/**
 * Record device id / IP for later abuse checks. Each field is filled independently and only while
 * null, so a first login without the header is completed by a later call that has it.
 */
export async function recordSignupContext(userId: string, ctx: { deviceId?: string | null; ip?: string | null }): Promise<void> {
  const dev = ctx.deviceId || null;
  const ip = normIp(ctx.ip);
  if (dev) await prisma.user.updateMany({ where: { id: userId, signupDeviceId: null }, data: { signupDeviceId: dev } }).catch(() => {});
  if (ip) await prisma.user.updateMany({ where: { id: userId, signupIp: null }, data: { signupIp: ip } }).catch(() => {});
}

/**
 * Attach a referral code to user B (OTP verify and POST /api/referral/apply). B-state checks run
 * BEFORE the code lookup so the outcome for a bad code never differs by B's state; the route collapses
 * every code-dependent failure to one uniform error.
 */
export async function applyReferralCode(
  userId: string,
  codeRaw: string,
  ctx: { deviceId?: string | null; ip?: string | null } = {},
): Promise<{ status: ReferralApplyStatus; referrerId?: string; reason?: string }> {
  const me = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, referralCode: true, referredById: true, signupDeviceId: true, signupIp: true, createdAt: true, phone: true, alternatePhone: true },
  });
  if (!me) return { status: "INVALID" };
  if (me.referredById) return { status: "ALREADY_REFERRED" };
  const code = String(codeRaw || "").trim().toUpperCase();
  if (!code) return { status: "INVALID" };
  if (!(await isNewUserForReferral(me.id))) return { status: "NOT_ELIGIBLE" };
  if (me.referralCode && me.referralCode === code) return { status: "SELF" };
  const referrer = await findReferrerByCode(code);
  if (!referrer) return { status: "INVALID" };
  if (referrer.id === me.id) return { status: "SELF" };

  // Same person on two accounts: shared main / alternate mobile number (last 10 digits).
  // Clients see the same outcome as any abuse block; the distinct reason stays internal.
  if (sharedPhoneReason(referrer, me)) {
    console.warn(`[Referral] SHARED_PHONE: apply blocked for referee ${me.id} / referrer ${referrer.id}`);
    return { status: "SUSPECTED_ABUSE", reason: "SHARED_PHONE" };
  }

  await recordSignupContext(me.id, ctx);
  const verdict = assessReferralAbuse(
    { deviceId: ctx.deviceId || me.signupDeviceId, ip: ctx.ip || me.signupIp, createdAt: me.createdAt },
    { deviceId: referrer.signupDeviceId, ip: referrer.signupIp, createdAt: referrer.createdAt },
  );
  if (verdict === "BLOCK") return { status: "SUSPECTED_ABUSE" };
  if (verdict === "REVIEW") console.warn(`[Referral] review: weak IP/subnet match between referee ${me.id} and referrer ${referrer.id}`);

  // Velocity: one referrer cannot collect unlimited new accounts per day, and one public IP cannot create many accounts.
  const since = new Date(Date.now() - 24 * 3600_000);
  const ipNow = normIp(ctx.ip || me.signupIp);
  const ipReal = !!ipNow && !isSharedOrProxyIp(ipNow);
  const [referrerNewToday, sameIpToday] = await Promise.all([
    prisma.user.count({ where: { referredById: referrer.id, createdAt: { gte: since } } }),
    ipReal ? prisma.user.count({ where: { signupIp: ipNow, createdAt: { gte: since } } }) : Promise.resolve(0),
  ]);
  const vv = velocityVerdict(referrerNewToday, sameIpToday, ipReal);
  if (vv !== "OK") {
    console.warn(`[Referral] ${vv}: apply blocked for referee ${me.id} / referrer ${referrer.id}`);
    return { status: "SUSPECTED_ABUSE", reason: vv };
  }

  const cycle = await createsReferralCycle(me.id, referrer.id, async (id) => {
    const u = await prisma.user.findUnique({ where: { id }, select: { referredById: true } });
    return u?.referredById ?? null;
  });
  if (cycle) return { status: "SUSPECTED_ABUSE" };

  const res = await prisma.user.updateMany({ where: { id: me.id, referredById: null }, data: { referredById: referrer.id } });
  return res.count === 1 ? { status: "APPLIED", referrerId: referrer.id } : { status: "ALREADY_REFERRED" };
}

function maskPhone(phone?: string | null): string {
  const d = String(phone || "").replace(/\D/g, "").slice(-10);
  return d.length === 10 ? `+91 ${d.slice(0, 2)}••••••${d.slice(-2)}` : "Cikka member";
}

export interface ReferralTrigger {
  type: "BBPS" | "MALL";
  /** BBPS: sessionId (preferred) or setuOrderId; MALL: Order.id */
  ref: string;
  /** BBPS bill amount in rupees (billAmount only; threshold check). */
  amountRupees?: number | null;
}

/**
 * B made a qualifying real-money transaction: create A's HELD reward (never credits the wallet).
 * Idempotent: at most one non-VOID row per referee (partial unique index + in-tx check).
 */
export async function createReferralRewardIfEligible(refereeId: string, trigger: ReferralTrigger): Promise<{ created: boolean; rewardId?: string; reason?: string }> {
  if (!refereeId || !trigger.ref) return { created: false, reason: "bad_input" };
  if (trigger.type === "BBPS" && !meetsReferralBillThreshold(trigger.amountRupees)) {
    return { created: false, reason: "below_threshold" };
  }
  const b = await prisma.user.findUnique({ where: { id: refereeId }, select: { referredById: true, profileCompletedAt: true, phone: true, alternatePhone: true } });
  if (!b?.referredById || b.referredById === refereeId) return { created: false, reason: "not_referred" };
  if (!b.profileCompletedAt) return { created: false, reason: "profile_incomplete" };
  const referrerId = b.referredById;
  // Legacy instant rule: a friend already paid under the old key EARN_REFERRAL:<friendId> never earns again.
  const legacy = await prisma.loyaltyLedger.findFirst({
    where: { userId: referrerId, txType: WalletTxType.EARN_REFERRAL, idempotencyKey: { startsWith: `EARN_REFERRAL:${refereeId}` } },
    select: { id: true },
  });
  if (legacy) return { created: false, reason: "legacy_paid" };
  // Alternate phone can be added after signup, so the shared-number check runs again here.
  const referrer = await prisma.user.findUnique({ where: { id: referrerId }, select: { phone: true, alternatePhone: true } });
  if (referrer && sharedPhoneReason(referrer, b)) return { created: false, reason: "shared_phone" };
  if (trigger.type === "MALL") {
    const o = await prisma.order.findUnique({
      where: { id: trigger.ref },
      select: { userId: true, status: true, isPointsRedemption: true, isReplacement: true, orderNumber: true, customerName: true },
    });
    if (!o || o.userId !== refereeId || !isRealMoneyMallOrder(o)) return { created: false, reason: "not_real_money_order" };
  }

  try {
    const out = await prisma.$transaction(async (tx) => {
      // Serialize slot assignment per referrer.
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${referrerId} FOR UPDATE`;
      const existing = await tx.referralReward.findFirst({ where: { refereeId, status: { in: ACTIVE_STATUSES } }, select: { id: true } });
      if (existing) return { created: false, rewardId: existing.id, reason: "exists" };
      const occupied = await tx.referralReward.count({ where: { referrerId, status: { in: SLOT_STATUSES } } });
      const slotNo = nextSlot(occupied);
      const row = await tx.referralReward.create({
        data: {
          referrerId,
          refereeId,
          slotNo,
          points: tierPoints(slotNo),
          triggerType: trigger.type as ReferralTriggerType,
          triggerRef: trigger.ref,
        },
      });
      return { created: true, rewardId: row.id, referrerId, points: row.points };
    });
    if ((out as any).created && (out as any).referrerId) {
      // Referrer is told their reward is on hold (P0 push + in-app, deduped per reward).
      void (async () => {
        const friend = await prisma.user.findUnique({ where: { id: refereeId }, select: { firstName: true, name: true } }).catch(() => null);
        await notifyReferral({ userId: (out as any).referrerId, kind: "held", points: (out as any).points, friend: friend?.firstName || friend?.name || undefined, refId: out.rewardId! });
      })();
    }
    return { created: out.created, rewardId: out.rewardId, ...("reason" in out ? { reason: (out as any).reason } : {}) };
  } catch (e: any) {
    if (e?.code === "P2002") return { created: false, reason: "exists" };
    throw e;
  }
}

/** Awaited, error-logged wrapper for call sites (the retry sweep recovers anything that throws here). */
export async function triggerReferralSafely(refereeId: string | null | undefined, trigger: ReferralTrigger): Promise<void> {
  if (!refereeId) return;
  try {
    await createReferralRewardIfEligible(refereeId, trigger);
  } catch (e: any) {
    console.error(`[Referral] trigger failed for ${refereeId} (${trigger.type}:${trigger.ref}): ${e?.message || e}`);
  }
}

/**
 * Find B's EARLIEST qualifying txn (BBPS billAmount >= 250 SUCCESS, or a real-money Mall order) and
 * trigger. Used by the sweep and by onProfileChanged so late-completing profiles are picked up at once.
 */
export async function triggerReferralFromExistingTxns(refereeId: string, since?: Date): Promise<boolean> {
  const createdAt = since ? { gte: since } : undefined;
  const [bill, order] = await Promise.all([
    prisma.bbpsTransaction.findFirst({
      where: { userId: refereeId, status: BbpsTxnStatus.SUCCESS, billAmount: { gte: REFERRAL_MIN_BILL_RUPEES }, ...(createdAt ? { createdAt } : {}) },
      orderBy: { createdAt: "asc" },
    }),
    prisma.order.findFirst({
      where: { userId: refereeId, ...realMoneyMallOrderWhere(), ...(createdAt ? { createdAt } : {}) },
      orderBy: { createdAt: "asc" },
      select: { id: true, createdAt: true },
    }),
  ]);
  const cands: Array<{ at: number; t: ReferralTrigger }> = [];
  if (bill && meetsReferralBillThreshold(bill.billAmount)) {
    cands.push({ at: bill.createdAt.getTime(), t: { type: "BBPS", ref: bill.sessionId || bill.setuOrderId || bill.id, amountRupees: Number(bill.billAmount) } });
  }
  if (order) cands.push({ at: order.createdAt.getTime(), t: { type: "MALL", ref: order.id } });
  cands.sort((x, y) => x.at - y.at);
  for (const c of cands) {
    const r = await createReferralRewardIfEligible(refereeId, c.t);
    if (r.created) return true;
    if (r.reason === "exists") return false;
  }
  return false;
}

/** Fire-and-forget-safe variant for onProfileChanged. */
export async function triggerReferralOnProfileComplete(userId: string): Promise<void> {
  try {
    const u = await prisma.user.findUnique({ where: { id: userId }, select: { referredById: true } });
    if (!u?.referredById) return;
    await triggerReferralFromExistingTxns(userId);
  } catch (e: any) {
    console.error(`[Referral] profile-complete trigger failed for ${userId}: ${e?.message || e}`);
  }
}

/* ───────────── release / reversal (atomic) ───────────── */

/**
 * PENDING_HOLD -> RELEASED and credit A's Rewards Wallet in ONE transaction (key REFERRAL:<id>).
 * Points are recomputed here: tierPoints(RELEASED non-reversed rows of A + 1).
 */
export async function releaseReferralReward(rewardId: string): Promise<boolean> {
  // A number added after the hold was created (alternate phone) can still reveal a duplicate account.
  const pre = await prisma.referralReward.findUnique({ where: { id: rewardId }, select: { status: true, referrerId: true, refereeId: true } });
  if (pre?.status === S.PENDING_HOLD) {
    const [ra, fr] = await Promise.all([
      prisma.user.findUnique({ where: { id: pre.referrerId }, select: { phone: true, alternatePhone: true } }),
      prisma.user.findUnique({ where: { id: pre.refereeId }, select: { phone: true, alternatePhone: true } }),
    ]);
    if (ra && fr && sharedPhoneReason(ra, fr)) {
      console.warn(`[Referral] SHARED_PHONE: hold ${rewardId} voided at release`);
      await reverseReferralReward(rewardId);
      return false;
    }
  }
  const done = await prisma.$transaction(async (tx) => {
    const r0 = await tx.referralReward.findUnique({ where: { id: rewardId } });
    if (!r0 || r0.status !== S.PENDING_HOLD) return null;
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${r0.referrerId} FOR UPDATE`;
    const r = await tx.referralReward.findUnique({ where: { id: rewardId } });
    if (!r || r.status !== S.PENDING_HOLD) return null;
    const releasedCount = await tx.referralReward.count({ where: { referrerId: r.referrerId, status: S.RELEASED } });
    const slotNo = nextSlot(releasedCount);
    const points = tierPoints(slotNo);
    await tx.referralReward.update({
      where: { id: r.id },
      data: { status: S.RELEASED, releasedAt: new Date(), points, slotNo, needsReviewAt: null, reviewReason: null },
    });
    await applyEntryTx(tx, {
      userId: r.referrerId,
      txType: WalletTxType.EARN_REFERRAL,
      pointsDelta: points,
      idempotencyKey: `REFERRAL:${r.id}`,
      description: `Referral reward (${points} CI Points, referral #${slotNo})`,
    });
    return { referrerId: r.referrerId, refereeId: r.refereeId, points };
  });
  if (!done) return false;
  await notifyReferral({ userId: done.referrerId, kind: "unlocked", points: done.points, refId: rewardId });
  return true;
}

/**
 * Reverse a reward. PENDING_HOLD -> VOID (audit row; B may qualify again). RELEASED -> REVERSED
 * (B stays dead; tier freed because REVERSED does not count): in the SAME transaction debit A up to
 * available points (key REFERRAL_REV:<id>) and record shortfallPoints.
 */
export async function reverseReferralReward(rewardId: string): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      let revInfo: { referrerId: string; points: number } | null = null;
      const ok = await prisma.$transaction(async (tx) => {
        const r0 = await tx.referralReward.findUnique({ where: { id: rewardId } });
        if (!r0 || r0.status === S.REVERSED || r0.status === S.VOID) return false;
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${r0.referrerId} FOR UPDATE`;
        const r = await tx.referralReward.findUnique({ where: { id: rewardId } });
        if (!r || r.status === S.REVERSED || r.status === S.VOID) return false;
        revInfo = { referrerId: r.referrerId, points: r.points };
        if (r.status === S.PENDING_HOLD) {
          await tx.referralReward.update({ where: { id: r.id }, data: { status: S.VOID, reversedAt: new Date(), needsReviewAt: null } });
          return true;
        }
        await debitForReversal(tx, r);
        return true;
      });
      if (ok && revInfo) await notifyReferral({ userId: (revInfo as any).referrerId, kind: "reversed", points: (revInfo as any).points, refId: rewardId });
      return ok;
    } catch (e: any) {
      // A concurrent spend dropped the balance below what we read; re-read and retry.
      if (e?.code === "INSUFFICIENT_BALANCE" && attempt < 2) continue;
      throw e;
    }
  }
  return false;
}

async function debitForReversal(tx: any, r: { id: string; referrerId: string; points: number; slotNo: number }): Promise<void> {
  const w = await tx.userWallet.findUnique({ where: { userId: r.referrerId }, select: { ciPoints: true } });
  const take = Math.min(r.points, Math.max(0, w?.ciPoints ?? 0));
  await tx.referralReward.update({
    where: { id: r.id },
    data: { status: S.REVERSED, reversedAt: new Date(), shortfallPoints: r.points - take },
  });
  if (take > 0) {
    await applyEntryTx(tx, {
      userId: r.referrerId,
      txType: WalletTxType.DEBIT_REFUND,
      pointsDelta: -take,
      idempotencyKey: `REFERRAL_REV:${r.id}`,
      description: `Referral reward reversed (referral #${r.slotNo})`,
    });
  }
  if (take < r.points) console.warn(`[Referral] reward ${r.id}: ${r.points - take} CI Points already spent, shortfall recorded.`);
}

/**
 * Reconciler: (1) RELEASED rows lacking their REFERRAL:<id> ledger credit get credited;
 * (2) REVERSED-after-release rows lacking REFERRAL_REV:<id> (when a debit was due) get debited;
 * (3) legacy REVERSED rows that never released become VOID so B can qualify again.
 * New code is atomic so these only repair legacy / crashed-mid-flight data. Cursor by id.
 */
export async function reconcileReferralLedger(graceMs = 2 * 60_000): Promise<{ credited: number; debited: number; voided: number }> {
  const out = { credited: 0, debited: 0, voided: 0 };
  const cutoff = new Date(Date.now() - graceMs);
  const legacy = await prisma.referralReward.updateMany({ where: { status: S.REVERSED, releasedAt: null }, data: { status: S.VOID } });
  out.voided = legacy.count;

  let cursor: string | undefined;
  for (let i = 0; i < 100; i++) {
    const rows = await prisma.referralReward.findMany({
      where: { status: S.RELEASED, releasedAt: { lte: cutoff }, ...(cursor ? { id: { gt: cursor } } : {}) },
      orderBy: { id: "asc" },
      take: 200,
    });
    if (!rows.length) break;
    cursor = rows[rows.length - 1].id;
    // `REFERRAL_REWARD:<id>` is the key the earlier (Rajat) engine used for rows carried over in migration 20261221120000: already paid.
    const have = new Set((await prisma.loyaltyLedger.findMany({ where: { idempotencyKey: { in: rows.flatMap((r) => [`REFERRAL:${r.id}`, `REFERRAL_REWARD:${r.id}`]) } }, select: { idempotencyKey: true } })).map((l) => l.idempotencyKey));
    for (const r of rows) {
      if (have.has(`REFERRAL:${r.id}`) || have.has(`REFERRAL_REWARD:${r.id}`)) continue;
      try {
        await prisma.$transaction(async (tx) => {
          const cur = await tx.referralReward.findUnique({ where: { id: r.id } });
          if (!cur || cur.status !== S.RELEASED) return;
          const res = await applyEntryTx(tx, {
            userId: cur.referrerId, txType: WalletTxType.EARN_REFERRAL, pointsDelta: cur.points,
            idempotencyKey: `REFERRAL:${cur.id}`, description: `Referral reward (${cur.points} CI Points, referral #${cur.slotNo})`,
          });
          if (!res.duplicate) out.credited++;
        });
      } catch (e: any) { console.error(`[Referral] reconcile credit failed for ${r.id}: ${e?.message || e}`); }
    }
  }

  let cursor2: string | undefined;
  for (let i = 0; i < 100; i++) {
    const rows = await prisma.referralReward.findMany({
      where: { status: S.REVERSED, releasedAt: { not: null }, reversedAt: { lte: cutoff }, ...(cursor2 ? { id: { gt: cursor2 } } : {}) },
      orderBy: { id: "asc" },
      take: 200,
    });
    if (!rows.length) break;
    cursor2 = rows[rows.length - 1].id;
    const due = rows.filter((r) => r.points - r.shortfallPoints > 0);
    if (!due.length) continue;
    const have = new Set((await prisma.loyaltyLedger.findMany({ where: { idempotencyKey: { in: due.flatMap((r) => [`REFERRAL_REV:${r.id}`, `REVERSE_REFERRAL_REWARD:${r.id}`]) } }, select: { idempotencyKey: true } })).map((l) => l.idempotencyKey));
    for (const r of due) {
      if (have.has(`REFERRAL_REV:${r.id}`) || have.has(`REVERSE_REFERRAL_REWARD:${r.id}`)) continue;
      try {
        await prisma.$transaction(async (tx) => {
          const w = await tx.userWallet.findUnique({ where: { userId: r.referrerId }, select: { ciPoints: true } });
          const owed = r.points - r.shortfallPoints;
          const take = Math.min(owed, Math.max(0, w?.ciPoints ?? 0));
          await tx.referralReward.update({ where: { id: r.id }, data: { shortfallPoints: r.points - take } });
          if (take > 0) {
            await applyEntryTx(tx, {
              userId: r.referrerId, txType: WalletTxType.DEBIT_REFUND, pointsDelta: -take,
              idempotencyKey: `REFERRAL_REV:${r.id}`, description: `Referral reward reversed (referral #${r.slotNo})`,
            });
            out.debited++;
          }
        });
      } catch (e: any) { console.error(`[Referral] reconcile debit failed for ${r.id}: ${e?.message || e}`); }
    }
  }
  return out;
}

/* ───────────── outcome hooks ───────────── */

/** Setu webhook hooks (refs: any of sessionId / setuOrderId / row id). Amount rule: billAmount only. */
export async function onBbpsReferralOutcome(
  txn: { userId?: string | null; status: BbpsTxnStatus; sessionId?: string | null; setuOrderId?: string | null; id?: string | null; amountPaid?: any; billAmount?: any },
): Promise<void> {
  const refs = [txn.sessionId, txn.setuOrderId, txn.id].filter((x): x is string => !!x);
  if (!refs.length) return;
  if (txn.status === BbpsTxnStatus.SUCCESS && txn.userId) {
    await triggerReferralSafely(txn.userId, { type: "BBPS", ref: refs[0], amountRupees: txn.billAmount == null ? null : Number(txn.billAmount) });
  }
  const rows = await prisma.referralReward.findMany({
    where: { triggerType: ReferralTriggerType.BBPS, triggerRef: { in: refs }, status: { in: [S.PENDING_HOLD, S.RELEASED] } },
  });
  for (const row of rows) {
    if (txn.status === BbpsTxnStatus.SUCCESS) await releaseReferralReward(row.id);
    else if (txn.status === BbpsTxnStatus.FAILED || txn.status === BbpsTxnStatus.REFUNDED) await reverseReferralReward(row.id);
  }
}

/**
 * Every order of one Razorpay checkout ("order_X", "order_X-2" ...) for this friend, as MallOrderLite.
 * A partial return only counts as "returned" when every unit of every item came back.
 */
async function loadCheckoutOrders(refereeId: string, orderNumber: string): Promise<MallOrderLite[]> {
  const ref = checkoutRefOf(orderNumber);
  const orders = await prisma.order.findMany({
    where: { userId: refereeId, OR: [{ orderNumber: ref }, { orderNumber: { startsWith: `${ref}-` } }] },
    select: {
      status: true, deliveredAt: true, updatedAt: true,
      items: { select: { quantity: true, returnedQty: true, product: { select: { returnPolicy: true } } } },
      returns: { select: { status: true } },
    },
  });
  return orders.map((o: any) => {
    const items: any[] = o.items ?? [];
    const allUnitsReturned = items.length > 0 && items.every((i) => (i.returnedQty ?? 0) >= (i.quantity ?? 1));
    return {
      status: String(o.status),
      deliveredAt: o.status === OrderStatus.DELIVERED ? (o.deliveredAt ?? o.updatedAt ?? null) : (o.deliveredAt ?? null),
      returnDays: getReturnWindowDays(o),
      returned: allUnitsReturned,
      returnPending: (o.returns ?? []).some((r: any) => r.status === "REQUESTED" || r.status === "APPROVED"),
    };
  });
}

/**
 * Checkout-level decision for a MALL reward (decideMallHold over all orders of the trigger order's
 * checkout). Trigger order missing => VOID (nothing stands).
 */
async function decideForMallReward(row: { refereeId: string; triggerRef: string }, now: Date = new Date()): Promise<ReturnType<typeof decideMallHold>> {
  const trigger = await prisma.order.findUnique({ where: { id: row.triggerRef }, select: { orderNumber: true } });
  if (!trigger) return { action: "VOID", reason: "Trigger order not found" };
  return decideMallHold(await loadCheckoutOrders(row.refereeId, trigger.orderNumber), now);
}

/**
 * Mall order cancelled pre-dispatch / RTO / returned (orderReversalHooks.onOrderReversed). The reward
 * is reversed only when EVERY order of the checkout is cancelled / RTO / fully returned: one dead
 * order does not void it while another still stands.
 */
export async function onMallOrderReversedReferral(orderId: string): Promise<void> {
  const o = await prisma.order.findUnique({ where: { id: orderId }, select: { orderNumber: true, userId: true } });
  if (!o?.userId) return;
  const ref = checkoutRefOf(o.orderNumber);
  const siblings = await prisma.order.findMany({
    where: { userId: o.userId, OR: [{ orderNumber: ref }, { orderNumber: { startsWith: `${ref}-` } }] },
    select: { id: true },
  });
  const ids = Array.from(new Set([orderId, ...siblings.map((x: any) => x.id)]));
  const rows = await prisma.referralReward.findMany({
    where: { triggerType: ReferralTriggerType.MALL, triggerRef: { in: ids }, status: { in: [S.PENDING_HOLD, S.RELEASED] } },
  });
  if (!rows.length) return;
  const decision = decideMallHold(await loadCheckoutOrders(o.userId, o.orderNumber));
  if (decision.action !== "VOID") return;
  for (const row of rows) await reverseReferralReward(row.id);
}

/** Real-money Mall orders only (shared predicate): C-Cart / points / bypass / reversed orders are excluded. */
export async function onMallOrdersPaid(userId: string | null | undefined, orderIds: string[]): Promise<void> {
  if (!userId || !orderIds.length) return;
  try {
    const orders = await prisma.order.findMany({
      where: { id: { in: orderIds }, userId },
      select: { id: true, userId: true, status: true, isPointsRedemption: true, isReplacement: true, orderNumber: true, customerName: true },
      orderBy: { createdAt: "asc" },
    });
    const real = orders.find((o) => isRealMoneyMallOrder(o));
    if (real) await triggerReferralSafely(userId, { type: "MALL", ref: real.id });
  } catch (e: any) {
    console.error(`[Referral] mall trigger failed for ${userId}: ${e?.message || e}`);
  }
}

/* ───────────── cron work ───────────── */

export const BBPS_PENDING_REVIEW_MS = 24 * 3_600_000;
export const MALL_SHIPPED_ALERT_MS = 30 * 86_400_000;

async function flagForReview(id: string, reason: string): Promise<void> {
  const res = await prisma.referralReward.updateMany({ where: { id, status: S.PENDING_HOLD, needsReviewAt: null }, data: { needsReviewAt: new Date(), reviewReason: reason } });
  if (res.count) console.error(`[Referral] ALERT hold ${id} needs review: ${reason}`);
}

/** Cron: release MALL holds whose order was delivered and return window elapsed; reverse dead orders; alert on stuck ones. */
export async function releaseEligibleMallRewards(now = new Date()): Promise<{ released: number; reversed: number; flagged: number }> {
  const out = { released: 0, reversed: 0, flagged: 0 };
  let cursor: string | undefined;
  for (let batch = 0; batch < 100; batch++) {
    const rows = await prisma.referralReward.findMany({
      where: { triggerType: ReferralTriggerType.MALL, status: S.PENDING_HOLD, ...(cursor ? { id: { gt: cursor } } : {}) },
      take: 200,
      orderBy: { id: "asc" },
    });
    if (!rows.length) break;
    cursor = rows[rows.length - 1].id;
    for (const row of rows) {
      try {
        const trigger = await prisma.order.findUnique({
          where: { id: row.triggerRef },
          select: { orderNumber: true, status: true, updatedAt: true },
        });
        const decision = await decideForMallReward(row, now);
        if (decision.action === "VOID") {
          if (await reverseReferralReward(row.id)) out.reversed++;
          continue;
        }
        if (decision.action === "WAIT") {
          // Alert only on a stuck in-transit trigger order (all remaining orders undelivered).
          if (trigger?.status === OrderStatus.SHIPPED && now.getTime() - trigger.updatedAt.getTime() > MALL_SHIPPED_ALERT_MS) {
            await flagForReview(row.id, "MALL order SHIPPED for more than 30 days");
            out.flagged++;
          }
          continue;
        }
        if (await releaseReferralReward(row.id)) out.released++;
      } catch (e: any) {
        console.error(`[Referral] mall release failed for ${row.id}: ${e?.message || e}`);
      }
    }
  }
  return out;
}

/** BBPS holds whose Setu outcome webhook was missed; PENDING for > 24h is flagged for review. */
export async function settleStuckBbpsHolds(now = new Date()): Promise<{ settled: number; flagged: number }> {
  const out = { settled: 0, flagged: 0 };
  let cursor: string | undefined;
  for (let batch = 0; batch < 100; batch++) {
    const holds = await prisma.referralReward.findMany({
      where: { triggerType: ReferralTriggerType.BBPS, status: S.PENDING_HOLD, ...(cursor ? { id: { gt: cursor } } : {}) },
      take: 200,
      orderBy: { id: "asc" },
    });
    if (!holds.length) break;
    cursor = holds[holds.length - 1].id;
    for (const h of holds) {
      try {
        const t = await prisma.bbpsTransaction.findFirst({
          where: { userId: h.refereeId, OR: [{ sessionId: h.triggerRef }, { setuOrderId: h.triggerRef }, { id: h.triggerRef }] },
          orderBy: { updatedAt: "desc" },
        });
        if (t && t.status !== BbpsTxnStatus.PENDING) {
          await onBbpsReferralOutcome(t);
          out.settled++;
        } else if (now.getTime() - h.createdAt.getTime() > BBPS_PENDING_REVIEW_MS) {
          await flagForReview(h.id, t ? "BBPS txn still PENDING after 24h" : "BBPS txn not found after 24h");
          out.flagged++;
        }
      } catch (e: any) {
        console.error(`[Referral] sweep settle failed for ${h.id}: ${e?.message || e}`);
      }
    }
  }
  return out;
}

/** Missed triggers: referred, profile-complete users with a qualifying txn and no active reward. Cursor by user id. */
export async function sweepMissedTriggers(): Promise<number> {
  let created = 0;
  const since = new Date(Date.now() - 90 * 86_400_000);
  const where: Prisma.UserWhereInput = {
    referredById: { not: null },
    profileCompletedAt: { not: null },
    referralRewardsReceived: { none: { status: { in: ACTIVE_STATUSES } } },
    OR: [
      { bbpsTransactions: { some: { status: BbpsTxnStatus.SUCCESS, billAmount: { gte: REFERRAL_MIN_BILL_RUPEES }, createdAt: { gte: since } } } },
      { orders: { some: { ...realMoneyMallOrderWhere(), createdAt: { gte: since } } } },
    ],
  };
  let cursor: string | undefined;
  for (let batch = 0; batch < 200; batch++) {
    const users = await prisma.user.findMany({ where: { ...where, ...(cursor ? { id: { gt: cursor } } : {}) }, select: { id: true }, orderBy: { id: "asc" }, take: 100 });
    if (!users.length) break;
    cursor = users[users.length - 1].id;
    for (const u of users) {
      try {
        if (await triggerReferralFromExistingTxns(u.id, since)) created++;
      } catch (e: any) {
        console.error(`[Referral] sweep trigger failed for ${u.id}: ${e?.message || e}`);
      }
    }
  }
  return created;
}

const SWEEP_LOCK_KEY = 7_204_001; // arbitrary app-wide advisory lock id for the referral sweep

export interface ReferralSweepResult {
  skipped?: boolean;
  created: number;
  bbpsSettled: number;
  bbpsFlagged: number;
  mall: { released: number; reversed: number; flagged: number };
  reconciled: { credited: number; debited: number; voided: number };
}

/**
 * Retry sweep, guarded by a transaction-scoped Postgres advisory lock (pg_try_advisory_xact_lock):
 * an overlapping run on any instance skips instead of racing. The lock-holding transaction stays open
 * for the run; the work itself uses its own connections.
 */
export async function runReferralSweep(): Promise<ReferralSweepResult> {
  const empty: ReferralSweepResult = { created: 0, bbpsSettled: 0, bbpsFlagged: 0, mall: { released: 0, reversed: 0, flagged: 0 }, reconciled: { credited: 0, debited: 0, voided: 0 } };
  return prisma.$transaction(
    async (tx) => {
      const lock = await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_try_advisory_xact_lock(${SWEEP_LOCK_KEY}) AS locked`;
      if (!lock?.[0]?.locked) return { ...empty, skipped: true };
      const reconciled = await reconcileReferralLedger();
      const created = await sweepMissedTriggers();
      const bbps = await settleStuckBbpsHolds();
      const mall = await releaseEligibleMallRewards();
      return { created, bbpsSettled: bbps.settled, bbpsFlagged: bbps.flagged, mall, reconciled };
    },
    { timeout: 10 * 60_000, maxWait: 10_000 },
  );
}

/* ───────────── summary ───────────── */

export interface ReferralSummary {
  code: string | null;
  totalReferrals: number;
  successful: number;
  pendingHold: Array<{ refereeMasked: string; points: number; status: string; triggerType: string }>;
  /** Every non-VOID reward with its status (PENDING_HOLD / RELEASED / REVERSED). */
  referrals: Array<{ refereeMasked: string; points: number; status: string; triggerType: string; createdAt: Date }>;
  nextSlotPoints: number;
  tiers: Array<{ slot: number; points: number }>;
  minBillAmount: number;
}

export async function getReferralSummary(userId: string): Promise<ReferralSummary> {
  const code = await ensureReferralCode(userId);
  const [totalReferrals, rewards, occupied] = await Promise.all([
    prisma.user.count({ where: { referredById: userId } }),
    prisma.referralReward.findMany({
      where: { referrerId: userId, status: { in: ACTIVE_STATUSES } },
      orderBy: { createdAt: "desc" },
      include: { referee: { select: { phone: true } } },
      take: 100,
    }),
    prisma.referralReward.count({ where: { referrerId: userId, status: { in: SLOT_STATUSES } } }),
  ]);
  const view = (r: (typeof rewards)[number]) => ({ refereeMasked: maskPhone(r.referee?.phone), points: r.points, status: r.status as string, triggerType: r.triggerType as string });
  return {
    code,
    totalReferrals,
    successful: rewards.filter((r) => r.status === S.RELEASED).length,
    pendingHold: rewards.filter((r) => r.status === S.PENDING_HOLD).map(view),
    referrals: rewards.map((r) => ({ ...view(r), createdAt: r.createdAt })),
    nextSlotPoints: tierPoints(nextSlot(occupied)),
    tiers: [1, 2, 3].map((slot) => ({ slot, points: tierPoints(slot) })),
    minBillAmount: REFERRAL_MIN_BILL_RUPEES,
  };
}

/** Referral points still on hold for this referrer (display only: shown as "Pending" in the wallet total). */
export async function getHeldReferralPoints(userId: string): Promise<number> {
  try {
    const agg = await prisma.referralReward.aggregate({
      where: { referrerId: userId, status: ReferralRewardStatus.PENDING_HOLD },
      _sum: { points: true },
    });
    return agg._sum.points ?? 0;
  } catch (e: any) {
    console.warn(`[Referral] getHeldReferralPoints failed for ${userId}: ${e?.message}`);
    return 0;
  }
}
