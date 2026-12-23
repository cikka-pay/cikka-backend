import { beforeEach, describe, expect, it, vi } from "vitest";

const st = vi.hoisted(() => ({
  users: [] as any[], rewards: [] as any[], orders: [] as any[], txns: [] as any[],
  ledger: [] as any[], wallets: {} as Record<string, number>, lockHeld: false, failCredit: false, seq: 0,
}));

vi.mock("../../config/prisma", () => {
  const cmp = (val: any, v: any): boolean => {
    const t = (x: any) => (x instanceof Date ? x.getTime() : x);
    return Object.entries(v).every(([op, arg]: [string, any]) => {
      if (op === "in") return arg.includes(val);
      if (op === "notIn") return !arg.includes(val);
      if (op === "not") return arg === null ? val != null : val !== arg && (typeof arg !== "object" || !cmp(val, arg));
      if (op === "gte") return val != null && Number(t(val)) >= Number(t(arg));
      if (op === "lte") return val != null && Number(t(val)) <= Number(t(arg));
      if (op === "gt") return val != null && String(val) > String(arg) || (typeof val === "number" && val > arg);
      if (op === "startsWith") return String(val ?? "").startsWith(arg);
      if (op === "contains") return String(val ?? "").includes(arg);
      return true;
    });
  };
  const match = (r: any, w: any): boolean =>
    Object.entries(w || {}).every(([k, v]: [string, any]) => {
      if (k === "OR") return v.some((x: any) => match(r, x));
      if (k === "NOT") return !v.some((x: any) => match(r, x));
      if (v && typeof v === "object" && !(v instanceof Date)) return cmp(r[k], v);
      return r[k] === v;
    });
  const table = (rows: () => any[], mk?: (data: any) => any) => ({
    findUnique: async ({ where }: any) => rows().find((r) => match(r, where)) ?? null,
    findFirst: async ({ where, orderBy }: any) => {
      const f = rows().filter((r) => match(r, where));
      if (orderBy?.createdAt === "asc") f.sort((a, b) => a.createdAt - b.createdAt);
      return f[0] ?? null;
    },
    findMany: async ({ where, take, orderBy }: any) => {
      let f = rows().filter((r) => match(r, where));
      if (orderBy?.id === "asc") f = f.sort((a, b) => String(a.id).localeCompare(String(b.id)));
      return take ? f.slice(0, take) : f;
    },
    count: async ({ where }: any) => rows().filter((r) => match(r, where)).length,
    create: async ({ data }: any) => mk!(data),
    update: async ({ where, data }: any) => { const r = rows().find((x) => match(x, where)); Object.assign(r, data); return r; },
    updateMany: async ({ where, data }: any) => { const f = rows().filter((r) => match(r, where)); f.forEach((r) => Object.assign(r, data)); return { count: f.length }; },
  });
  const rewards = table(() => st.rewards, (data) => {
    if (data.status === undefined && st.rewards.some((r) => r.refereeId === data.refereeId && r.status !== "VOID")) {
      throw Object.assign(new Error("dup"), { code: "P2002" });
    }
    const row = { id: `rw${String(++st.seq).padStart(4, "0")}`, status: "PENDING_HOLD", releasedAt: null, reversedAt: null, shortfallPoints: 0, createdAt: new Date(), needsReviewAt: null, ...data };
    st.rewards.push(row); return row;
  });
  const users: any = table(() => st.users);
  const baseUsersFindMany = users.findMany;
  // Sweep fake: honour cursor + take + "no active reward"; qualifying-ness is decided per user by the service.
  users.findMany = async ({ where, take }: any) => {
    if (where?.referralRewardsReceived) {
      return st.users
        .filter((u) => u.referredById && u.profileCompletedAt && (!where.id?.gt || u.id > where.id.gt) && !st.rewards.some((r) => r.refereeId === u.id && r.status !== "VOID"))
        .sort((a, b) => a.id.localeCompare(b.id)).slice(0, take).map((u) => ({ id: u.id }));
    }
    return baseUsersFindMany({ where, take });
  };
  const prisma: any = {
    referralReward: rewards,
    user: users,
    order: table(() => st.orders),
    bbpsTransaction: table(() => st.txns),
    loyaltyLedger: table(() => st.ledger),
    userWallet: { findUnique: async ({ where }: any) => ({ ciPoints: st.wallets[where.userId] ?? 0 }) },
    $queryRaw: async (strings: any) => (String(strings.join?.("")).includes("pg_try_advisory") ? [{ locked: !st.lockHeld }] : []),
    // Real atomicity semantics: roll back every table on throw.
    $transaction: async (fn: any) => {
      const snap = JSON.stringify({ r: st.rewards, l: st.ledger, w: st.wallets });
      try { return await fn(prisma); } catch (e) {
        const s = JSON.parse(snap, (k, v) => (/At$/.test(k) && typeof v === "string" ? new Date(v) : v));
        st.rewards.splice(0, st.rewards.length, ...s.r); st.ledger.splice(0, st.ledger.length, ...s.l); st.wallets = s.w;
        throw e;
      }
    },
  };
  return { prisma };
});
vi.mock("../../services/wallet.service", () => ({
  applyEntryTx: async (_tx: any, i: any) => {
    if (i.idempotencyKey && st.ledger.some((l) => l.idempotencyKey === i.idempotencyKey)) return { duplicate: true, entry: {}, wallet: {} };
    if (i.pointsDelta > 0 && st.failCredit) throw new Error("wallet down");
    const bal = st.wallets[i.userId] ?? 0;
    if (bal + i.pointsDelta < 0) throw Object.assign(new Error("insufficient"), { code: "INSUFFICIENT_BALANCE" });
    st.wallets[i.userId] = bal + i.pointsDelta;
    st.ledger.push({ idempotencyKey: i.idempotencyKey, pointsDelta: i.pointsDelta, userId: i.userId });
    return { duplicate: false, entry: {}, wallet: {} };
  },
}));
vi.mock("../../services/orderRewardLock.service", () => ({ getReturnWindowDays: () => 7, RETURN_WINDOW_DAYS: 7, returnPolicyToDays: () => 7 }));
vi.mock("../../utils/userNotifications", () => ({ createUserNotificationSafely: vi.fn(async () => {}) }));

import {
  tierPoints, createReferralRewardIfEligible, releaseReferralReward, reverseReferralReward, onBbpsReferralOutcome,
  onMallOrdersPaid, releaseEligibleMallRewards, applyReferralCode, meetsReferralBillThreshold, isRealMoneyMallOrder,
  realMoneyMallOrderWhere, assessReferralAbuse, createsReferralCycle, reconcileReferralLedger, runReferralSweep,
  sweepMissedTriggers, triggerReferralOnProfileComplete, getReferralSummary,
} from "../../services/referral.service";
import { parseTrustProxy } from "../../utils/trustProxy";
import { createRateLimiter } from "../../middleware/rateLimit.middleware";

const A = "A";
const mkB = (id: string, extra: any = {}) => st.users.push({ id, referredById: A, profileCompletedAt: new Date(), referralCode: `CI${id}`, createdAt: new Date(), ...extra });
const bill = (id: string, userId: string, amt: number | null, extra: any = {}) =>
  st.txns.push({ id, sessionId: `s-${id}`, userId, status: "SUCCESS", billAmount: amt, createdAt: new Date(Date.now() - 1000), ...extra });
const BBPS = (ref: string, amountRupees = 300) => ({ type: "BBPS" as const, ref, amountRupees });

beforeEach(() => {
  Object.assign(st, {
    users: [{ id: A, referralCode: "CIAAAAAA", signupDeviceId: "d1", signupIp: "8.8.8.1", createdAt: new Date(0) }],
    rewards: [], orders: [], txns: [], ledger: [], wallets: { [A]: 0 }, lockHeld: false, failCredit: false, seq: 0,
  });
});

describe("pure rules", () => {
  it("tiers 300/200/50", () => expect([1, 2, 3, 4, 50].map(tierPoints)).toEqual([300, 200, 50, 50, 50]));
  it("threshold: 249.99 no, 250 yes, 0/null/NaN missing", () => {
    expect([249.99, 250, 0, null, undefined, "abc", "250.00"].map(meetsReferralBillThreshold)).toEqual([false, true, false, false, false, false, true]);
  });
  it("real-money predicate and its where-clause agree", () => {
    const base = { userId: "u", status: "PENDING", isPointsRedemption: false, orderNumber: "ORD-1", customerName: "Ravi" };
    expect(isRealMoneyMallOrder(base)).toBe(true);
    for (const bad of [{ status: "CANCELLED" }, { status: "RETURNED" }, { isPointsRedemption: true }, { orderNumber: "ORD-RW-9" }, { orderNumber: "CIKKA-BYPASS-1" }, { customerName: "Ravi (RDM-1)" }, { userId: null }]) {
      expect(isRealMoneyMallOrder({ ...base, ...bad } as any)).toBe(false);
    }
    const w: any = realMoneyMallOrderWhere();
    expect(w.isPointsRedemption).toBe(false);
    expect(w.status.notIn).toEqual(["CANCELLED", "RETURNED"]);
    expect(JSON.stringify(w.NOT)).toContain("ORD-RW-");
    expect(JSON.stringify(w.NOT)).toContain("CIKKA-BYPASS-");
    expect(JSON.stringify(w.NOT)).toContain("RDM-");
  });
  it("abuse: device ids decide; IP alone never blocks; shared IPs ignored", () => {
    const now = new Date();
    expect(assessReferralAbuse({ deviceId: "x", ip: "8.8.8.1" }, { deviceId: "x", ip: "9.9.9.9" })).toBe("BLOCK");
    expect(assessReferralAbuse({ deviceId: "x", ip: "8.8.8.1" }, { deviceId: "y", ip: "8.8.8.1" })).toBe("OK");
    expect(assessReferralAbuse({ ip: "8.8.8.1", createdAt: now }, { deviceId: "y", ip: "8.8.8.1", createdAt: now })).toBe("REVIEW");
    expect(assessReferralAbuse({ ip: "8.8.8.7", createdAt: now }, { ip: "8.8.8.1", createdAt: now })).toBe("BLOCK"); // same /24, device-less, same minutes
    expect(assessReferralAbuse({ ip: "8.8.8.7", createdAt: now }, { ip: "8.8.8.1", createdAt: new Date(now.getTime() - 3600_000) })).toBe("REVIEW");
    expect(assessReferralAbuse({ ip: "10.0.0.5", createdAt: now }, { ip: "10.0.0.5", createdAt: now })).toBe("OK"); // proxy/private
    process.env.REFERRAL_SHARED_IPS = "8.8.8.1";
    expect(assessReferralAbuse({ ip: "8.8.8.1", createdAt: now }, { ip: "8.8.8.1", createdAt: now })).toBe("OK");
    delete process.env.REFERRAL_SHARED_IPS;
  });
  it("cycle detection up to depth 5", async () => {
    const parents: Record<string, string | null> = { A: "B", B: "C", C: "D", D: "E", E: "F", F: "B" };
    const f = async (id: string) => parents[id] ?? null;
    expect(await createsReferralCycle("B", "A", f)).toBe(true); // A was referred by B
    expect(await createsReferralCycle("Z", "A", f)).toBe(false);
    expect(await createsReferralCycle("F", "A", f, 5)).toBe(true);
  });
  it("trust proxy parsing", () => {
    expect(parseTrustProxy(undefined, "production")).toBe(1);
    expect(parseTrustProxy(undefined, "development")).toBe(false);
    expect([parseTrustProxy("true"), parseTrustProxy("false"), parseTrustProxy("2"), parseTrustProxy("loopback,10.0.0.0/8")]).toEqual([true, false, 2, "loopback,10.0.0.0/8"]);
  });
  it("rate limiter blocks the 6th hit in the window", () => {
    const rl = createRateLimiter({ windowMs: 1000, max: 5, key: () => "k" });
    let status = 0; const res: any = { setHeader() {}, status(c: number) { status = c; return this; }, json() {} };
    let passed = 0; for (let i = 0; i < 6; i++) rl({} as any, res, () => { passed++; });
    expect([passed, status]).toEqual([5, 429]);
  });
});

describe("creation + tiers", () => {
  it("slots assigned in order; 249.99 creates nothing, 250 does", async () => {
    for (const id of ["B1", "B2", "B3", "B4", "B5"]) mkB(id);
    expect((await createReferralRewardIfEligible("B5", BBPS("x", 249.99))).reason).toBe("below_threshold");
    for (const id of ["B1", "B2", "B3", "B4"]) await createReferralRewardIfEligible(id, BBPS(`s-${id}`, 250));
    expect(st.rewards.map((r) => r.points)).toEqual([300, 200, 50, 50]);
  });
  it("tier is recomputed after a RELEASED reward is reversed (no burned slot)", async () => {
    for (const id of ["B1", "B2", "B3"]) mkB(id);
    await createReferralRewardIfEligible("B1", BBPS("s1")); await createReferralRewardIfEligible("B2", BBPS("s2"));
    await releaseReferralReward("rw0001"); await releaseReferralReward("rw0002");
    expect(st.wallets[A]).toBe(500);
    expect(await reverseReferralReward("rw0001")).toBe(true); // refund after release
    expect(st.rewards[0].status).toBe("REVERSED");
    expect(st.wallets[A]).toBe(200);
    await createReferralRewardIfEligible("B3", BBPS("s3"));
    expect(st.rewards[2].points).toBe(200); // 1 RELEASED non-reversed -> next is tier 2, not 50
    await releaseReferralReward("rw0003");
    expect(st.rewards[2].points).toBe(200);
    expect(st.wallets[A]).toBe(400);
  });
  it("release recomputes points from RELEASED count even if holds were created out of order", async () => {
    for (const id of ["B1", "B2"]) mkB(id);
    await createReferralRewardIfEligible("B1", BBPS("s1")); await createReferralRewardIfEligible("B2", BBPS("s2"));
    await releaseReferralReward("rw0002"); // second hold settles first
    expect(st.rewards[1].points).toBe(300);
  });
  it("failed first bill voids the hold and a later qualifying txn creates a new reward; released+reversed stays dead", async () => {
    mkB("B1"); mkB("B2");
    await createReferralRewardIfEligible("B1", BBPS("s1"));
    await onBbpsReferralOutcome({ userId: "B1", status: "FAILED" as any, sessionId: "s1" });
    expect(st.rewards[0].status).toBe("VOID");
    expect((await createReferralRewardIfEligible("B1", BBPS("s2"))).created).toBe(true);
    expect(st.rewards.map((r) => r.status)).toEqual(["VOID", "PENDING_HOLD"]);
    expect((await createReferralRewardIfEligible("B1", BBPS("s3"))).reason).toBe("exists");
    await createReferralRewardIfEligible("B2", BBPS("t1"));
    await releaseReferralReward("rw0003"); await reverseReferralReward("rw0003");
    expect((await createReferralRewardIfEligible("B2", BBPS("t2"))).reason).toBe("exists");
  });
  it("Mall: points / ORD-RW / bypass / cancelled orders never trigger", async () => {
    mkB("B1");
    st.orders.push(
      { id: "o1", userId: "B1", status: "PENDING", isPointsRedemption: true, orderNumber: "ORD-1", customerName: "x", createdAt: new Date() },
      { id: "o2", userId: "B1", status: "PENDING", isPointsRedemption: false, orderNumber: "ORD-RW-1", customerName: "x", createdAt: new Date() },
      { id: "o3", userId: "B1", status: "PENDING", isPointsRedemption: false, orderNumber: "CIKKA-BYPASS-1", customerName: "x", createdAt: new Date() },
      { id: "o4", userId: "B1", status: "CANCELLED", isPointsRedemption: false, orderNumber: "ORD-4", customerName: "x", createdAt: new Date() },
    );
    await onMallOrdersPaid("B1", ["o1", "o2", "o3", "o4"]);
    expect(st.rewards.length).toBe(0);
    st.orders.push({ id: "o5", userId: "B1", status: "PENDING", isPointsRedemption: false, orderNumber: "ORD-5", customerName: "x", createdAt: new Date() });
    await onMallOrdersPaid("B1", ["o1", "o5"]);
    expect(st.rewards.length).toBe(1);
  });
  it("Mall hold: released after delivery+window, voided when cancelled", async () => {
    mkB("B1"); mkB("B2");
    const o = (id: string, status: string, d: Date | null) => ({ id, userId: id === "o1" ? "B1" : "B2", status, isPointsRedemption: false, orderNumber: id, customerName: "x", deliveredAt: d, updatedAt: d ?? new Date(), createdAt: new Date(), items: [], returns: [] });
    st.orders.push(o("o1", "DELIVERED", new Date(Date.now() - 8 * 86_400_000)), o("o2", "PENDING", null));
    await createReferralRewardIfEligible("B1", { type: "MALL", ref: "o1" }); await createReferralRewardIfEligible("B2", { type: "MALL", ref: "o2" });
    st.orders[1].status = "CANCELLED";
    expect(await releaseEligibleMallRewards()).toMatchObject({ released: 1, reversed: 1 });
    expect(st.rewards.map((r) => r.status)).toEqual(["RELEASED", "VOID"]);
  });
});

describe("Rajat rules merged", () => {
  const mo = (id: string, num: string, status: string, d: Date | null, extra: any = {}) =>
    st.orders.push({ id, userId: "B1", status, isPointsRedemption: false, orderNumber: num, customerName: "x", deliveredAt: d, updatedAt: d ?? new Date(), createdAt: new Date(), items: [], returns: [], ...extra });
  const old = () => new Date(Date.now() - 20 * 86_400_000);

  it("shared phone / alternate phone cross-match blocks apply and creation", async () => {
    Object.assign(st.users[0], { phone: "+919876543210", alternatePhone: "9000000001" });
    mkB("B1", { phone: "+919111111111", alternatePhone: "9876543210", referredById: null, profileCompletedAt: null });
    st.orders.length = 0;
    expect(await applyReferralCode("B1", "CIAAAAAA")).toMatchObject({ status: "SUSPECTED_ABUSE", reason: "SHARED_PHONE" });
    mkB("B2", { phone: "9000000001" });
    expect((await createReferralRewardIfEligible("B2", BBPS("s2"))).reason).toBe("shared_phone");
    mkB("B3", { phone: "9222222222", alternatePhone: null });
    expect((await createReferralRewardIfEligible("B3", BBPS("s3"))).created).toBe(true);
  });
  it("alternate phone added after the hold: release voids it", async () => {
    mkB("B1", { phone: "9111111111" });
    Object.assign(st.users[0], { phone: "9876543210" });
    await createReferralRewardIfEligible("B1", BBPS("s1"));
    Object.assign(st.users[1], { alternatePhone: "+91 98765 43210" });
    expect(await releaseReferralReward("rw0001")).toBe(false);
    expect(st.rewards[0].status).toBe("VOID");
    expect(st.wallets[A]).toBe(0);
  });
  it("friend already paid under the legacy instant rule creates no reward", async () => {
    mkB("B1");
    st.ledger.push({ idempotencyKey: "EARN_REFERRAL:B1", pointsDelta: 300, userId: A, txType: "EARN_REFERRAL" });
    expect((await createReferralRewardIfEligible("B1", BBPS("s1"))).reason).toBe("legacy_paid");
    expect(st.rewards.length).toBe(0);
  });
  it("multi-order checkout: one cancelled order does not void; all cancelled voids", async () => {
    mkB("B1");
    mo("o1", "order_X", "DELIVERED", old()); mo("o2", "order_X-2", "PENDING", null);
    await createReferralRewardIfEligible("B1", { type: "MALL", ref: "o1" });
    st.orders[1].status = "CANCELLED";
    await (await import("../../services/referral.service")).onMallOrderReversedReferral("o2");
    expect(st.rewards[0].status).toBe("PENDING_HOLD");
    expect(await releaseEligibleMallRewards()).toMatchObject({ released: 1, reversed: 0 });
    expect(st.rewards[0].status).toBe("RELEASED");
  });
  it("multi-order checkout: waits while a sibling is undelivered; all cancelled/returned -> VOID", async () => {
    mkB("B1");
    mo("o1", "order_Y", "DELIVERED", old()); mo("o2", "order_Y-2", "SHIPPED", null);
    await createReferralRewardIfEligible("B1", { type: "MALL", ref: "o1" });
    expect(await releaseEligibleMallRewards()).toMatchObject({ released: 0, reversed: 0 });
    st.orders[0].status = "RETURNED"; st.orders[1].status = "CANCELLED";
    await (await import("../../services/referral.service")).onMallOrderReversedReferral("o1");
    expect(st.rewards[0].status).toBe("VOID");
  });
  it("partial return keeps the reward; every unit returned voids", async () => {
    mkB("B1");
    mo("o1", "order_Z", "DELIVERED", old(), { items: [{ quantity: 2, returnedQty: 1 }] });
    await createReferralRewardIfEligible("B1", { type: "MALL", ref: "o1" });
    const svc = await import("../../services/referral.service");
    await svc.onMallOrderReversedReferral("o1");
    expect(st.rewards[0].status).toBe("PENDING_HOLD");
    st.orders[0].items[0].returnedQty = 2;
    await svc.onMallOrderReversedReferral("o1");
    expect(st.rewards[0].status).toBe("VOID");
  });
  it("payment made BEFORE profile completion is picked up when the profile completes", async () => {
    mkB("B1", { profileCompletedAt: null });
    bill("t1", "B1", 300);
    expect((await createReferralRewardIfEligible("B1", BBPS("s-t1"))).reason).toBe("profile_incomplete");
    st.users[1].profileCompletedAt = new Date();
    await triggerReferralOnProfileComplete("B1");
    expect(st.rewards.length).toBe(1);
    expect(st.rewards[0].triggerRef).toBe("s-t1");
  });
});

describe("atomic release / reversal + reconciler", () => {
  it("wallet failure rolls the status change back (release stays PENDING_HOLD)", async () => {
    mkB("B1"); await createReferralRewardIfEligible("B1", BBPS("s1"));
    st.failCredit = true;
    await expect(releaseReferralReward("rw0001")).rejects.toThrow("wallet down");
    expect(st.rewards[0].status).toBe("PENDING_HOLD");
    expect(st.ledger.length).toBe(0);
    st.failCredit = false;
    expect(await releaseReferralReward("rw0001")).toBe(true);
    expect(await releaseReferralReward("rw0001")).toBe(false); // idempotent
    expect(st.ledger.filter((l) => l.idempotencyKey === "REFERRAL:rw0001").length).toBe(1);
  });
  it("reversal debits up to available and records the shortfall in the same tx", async () => {
    mkB("B1"); await createReferralRewardIfEligible("B1", BBPS("s1"));
    await releaseReferralReward("rw0001"); st.wallets[A] = 120; // spent 180
    await reverseReferralReward("rw0001");
    expect(st.rewards[0]).toMatchObject({ status: "REVERSED", shortfallPoints: 180 });
    expect(st.wallets[A]).toBe(0);
    expect(st.ledger.find((l) => l.idempotencyKey === "REFERRAL_REV:rw0001")?.pointsDelta).toBe(-120);
  });
  it("reconciler repairs RELEASED without credit, REVERSED without debit, legacy pre-release REVERSED", async () => {
    const old = new Date(Date.now() - 3600_000);
    st.rewards.push(
      { id: "r1", referrerId: A, refereeId: "B1", status: "RELEASED", points: 300, slotNo: 1, releasedAt: old, reversedAt: null, shortfallPoints: 0 },
      { id: "r2", referrerId: A, refereeId: "B2", status: "REVERSED", points: 200, slotNo: 2, releasedAt: old, reversedAt: old, shortfallPoints: 0 },
      { id: "r3", referrerId: A, refereeId: "B3", status: "REVERSED", points: 50, slotNo: 3, releasedAt: null, reversedAt: old, shortfallPoints: 0 },
    );
    st.wallets[A] = 1000;
    expect(await reconcileReferralLedger()).toEqual({ credited: 1, debited: 1, voided: 1 });
    expect(st.wallets[A]).toBe(1000 + 300 - 200);
    expect(st.rewards[2].status).toBe("VOID");
    expect(await reconcileReferralLedger()).toEqual({ credited: 0, debited: 0, voided: 0 }); // idempotent
  });
});

describe("apply gate", () => {
  const newB = (id: string, extra: any = {}) => st.users.push({ id, referredById: null, referralCode: `CI${id}`, profileCompletedAt: null, signupDeviceId: null, signupIp: null, createdAt: new Date(), ...extra });
  it("blocks same device, allows same public IP with different devices, fills null context later", async () => {
    newB("B1"); newB("B2");
    expect((await applyReferralCode("B1", "CIAAAAAA", { deviceId: "d1" })).status).toBe("SUSPECTED_ABUSE");
    const r = await applyReferralCode("B2", "ciaaaaaa", { deviceId: "d2", ip: "8.8.8.1" });
    expect(r.status).toBe("APPLIED");
    expect(st.users.find((u) => u.id === "B2")).toMatchObject({ referredById: A, signupDeviceId: "d2", signupIp: "8.8.8.1" });
  });
  it("blocks A<->B cycles", async () => {
    newB("B1"); st.users[0].referredById = "B1";
    expect((await applyReferralCode("B1", "CIAAAAAA", {})).status).toBe("SUSPECTED_ABUSE");
  });
  it("B-state checks do not depend on the code existing", async () => {
    newB("B1", { profileCompletedAt: new Date() });
    expect((await applyReferralCode("B1", "NOPE", {})).status).toBe("NOT_ELIGIBLE");
  });
});

describe("sweep", () => {
  it("cursor pages past 100 never-qualifying rows; threshold applied; profile-complete trigger works", async () => {
    // 150 referred users with only a 249.99 bill (never qualify) sort BEFORE 3 qualifying ones.
    for (let i = 0; i < 150; i++) { const id = `a${String(i).padStart(3, "0")}`; mkB(id); bill(`t${id}`, id, 249.99); }
    for (const id of ["z1", "z2"]) { mkB(id); bill(`t${id}`, id, 250); }
    mkB("z3"); bill("tz3", "z3", null);
    expect(await sweepMissedTriggers()).toBe(2);
    expect(st.rewards.map((r) => r.refereeId).sort()).toEqual(["z1", "z2"]);
    // Late-completing profile
    mkB("late", { profileCompletedAt: null }); bill("tl", "late", 400);
    st.users.find((u) => u.id === "late").profileCompletedAt = new Date();
    await triggerReferralOnProfileComplete("late");
    expect(st.rewards.some((r) => r.refereeId === "late")).toBe(true);
  });
  it("skips when the advisory lock is held, flags stale BBPS holds", async () => {
    st.lockHeld = true;
    expect((await runReferralSweep()).skipped).toBe(true);
    st.lockHeld = false;
    mkB("B1"); await createReferralRewardIfEligible("B1", BBPS("s1"));
    st.rewards[0].createdAt = new Date(Date.now() - 25 * 3600_000);
    st.txns.push({ id: "t1", sessionId: "s1", userId: "B1", status: "PENDING", updatedAt: new Date() });
    const r = await runReferralSweep();
    expect(r.bbpsFlagged).toBe(1);
    expect(st.rewards[0].needsReviewAt).toBeTruthy();
  });
});

describe("summary", () => {
  it("lists RELEASED/REVERSED with status, hides VOID, counts only live tiers", async () => {
    for (const id of ["B1", "B2", "B3"]) { mkB(id, { phone: "+919876543210" }); await createReferralRewardIfEligible(id, BBPS(`s${id}`)); }
    await releaseReferralReward("rw0001"); await reverseReferralReward("rw0002"); // VOID
    await releaseReferralReward("rw0003"); await reverseReferralReward("rw0003"); // REVERSED
    const sum = await getReferralSummary(A);
    expect(sum.referrals.map((r) => r.status).sort()).toEqual(["RELEASED", "REVERSED"]);
  });
});

describe("referral velocity limits", () => {
  it("blocks a referrer collecting too many accounts per day and one IP creating many accounts", async () => {
    const { velocityVerdict } = await import("../../services/referral.service");
    expect(velocityVerdict(0, 0, true)).toBe("OK");
    expect(velocityVerdict(5, 0, true)).toBe("REFERRER_VELOCITY");
    expect(velocityVerdict(0, 4, true)).toBe("IP_VELOCITY");
    expect(velocityVerdict(0, 9, false)).toBe("OK"); // shared / private address is never a signal
  });
});
