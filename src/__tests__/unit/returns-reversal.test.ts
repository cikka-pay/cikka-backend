import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Real-logic tests for returns / refunds / exchange. Only the outside world is faked:
 *  - an in-memory prisma (the tables the logic touches), transactions with rollback
 *  - a fake Razorpay that remembers refunds with their notes (so lookup-by-reversalKey works)
 *  - wallet ledger application (idempotent by key)
 * Everything else (claims, plans, proportions, grant clawback, settlement, exchange controller) is the production code.
 */
const m = vi.hoisted(() => {
  const state: any = {};
  const reset = () => {
    Object.assign(state, {
      orders: {}, items: [], returns: [], settlements: [], claims: [], grants: [], wallets: {}, ledgerKeys: new Set<string>(),
      credits: [] as any[], razorpayRefunds: [] as any[], transfersReversed: [] as any[], failNextRefund: false, failReturnUpdate: 0,
      failClaimDone: false, notifications: [] as any[], hooks: [] as string[], cashbackUsed: 0, seq: 0, product: null as any,
    });
  };
  reset();
  const matches: any = (row: any, where: any): boolean =>
    Object.entries(where || {}).every(([k, v]: [string, any]) => {
      if (k === "OR") return (v as any[]).some((w) => matches(row, w));
      if (v && typeof v === "object" && !(v instanceof Date)) {
        if ("in" in v) return v.in.includes(row[k]);
        if ("lt" in v) return row[k] != null && row[k] < v.lt;
        if ("gt" in v) return row[k] != null && row[k] > v.gt;
        if ("not" in v) return row[k] !== v.not;
        return true;
      }
      return row[k] === v;
    });
  const applyData = (row: any, data: any) => {
    for (const [k, v] of Object.entries<any>(data)) {
      if (v && typeof v === "object" && !(v instanceof Date) && ("increment" in v || "decrement" in v)) row[k] = (row[k] ?? 0) + (v.increment ?? -v.decrement);
      else row[k] = v;
    }
    return row;
  };
  const table = (name: string) => ({
    findMany: async ({ where }: any = {}) => m.state[name].filter((r: any) => matches(r, where)).map((r: any) => ({ ...r })),
    findFirst: async ({ where }: any = {}) => m.state[name].find((r: any) => matches(r, where)) ?? null,
    findUnique: async ({ where }: any) => m.state[name].find((r: any) => matches(r, where)) ?? null,
    findUniqueOrThrow: async ({ where }: any) => {
      const r = m.state[name].find((x: any) => matches(x, where));
      if (!r) throw new Error(`${name} not found`);
      return { ...r };
    },
    updateMany: async ({ where, data }: any) => {
      const rows = m.state[name].filter((r: any) => matches(r, where));
      rows.forEach((r: any) => applyData(r, data));
      return { count: rows.length };
    },
    update: async ({ where, data }: any) => {
      const r = m.state[name].find((x: any) => matches(x, where));
      if (!r) throw new Error(`${name} not found`);
      return applyData(r, data);
    },
  });
  return { state, reset, matches, applyData, table };
});

vi.mock("../../config/prisma", () => {
  const fake: any = {
    order: {
      findUnique: async ({ where, include }: any) => {
        const o = Object.values<any>(m.state.orders).find((x) => m.matches(x, where));
        if (!o) return null;
        return include?.items
          ? { ...o, items: m.state.items.filter((i: any) => i.orderId === o.id).map((i: any) => ({ ...i, product: { returnPolicy: "7_DAY_RETURN" } })), seller: null, user: null }
          : { ...o };
      },
      findUniqueOrThrow: async ({ where }: any) => {
        const o = Object.values<any>(m.state.orders).find((x) => m.matches(x, where));
        if (!o) throw new Error("order not found");
        return { ...o };
      },
      updateMany: async ({ where, data }: any) => {
        const rows = Object.values<any>(m.state.orders).filter((o) => m.matches(o, where));
        rows.forEach((o) => m.applyData(o, data));
        return { count: rows.length };
      },
      findMany: async () => [],
    },
    product: { findUnique: async () => m.state.product },
    orderItem: { findMany: async ({ where }: any) => m.state.items.filter((i: any) => m.matches(i, where)).map((i: any) => ({ ...i })) },
    return: {
      ...m.table("returns"),
      create: async ({ data }: any) => {
        const row = {
          id: `ret${++m.state.seq}`, status: "REQUESTED", isExchange: false, settledAt: null, rewardsReversedAt: null, exchangeRoutedAt: null,
          settlementPlan: null, cashRefunded: 0, cashbackRestored: 0, createdAt: new Date(), ...data,
        };
        m.state.returns.push(row);
        return { ...row, order: m.state.orders[row.orderId], product: { name: "P" } };
      },
      findUniqueOrThrow: async ({ where, include }: any) => {
        const r = m.state.returns.find((x: any) => m.matches(x, where));
        if (!r) throw new Error("return not found");
        return { ...r, ...(include?.order ? { order: m.state.orders[r.orderId] } : {}), ...(include?.product ? { product: { name: "P" } } : {}) };
      },
      update: async ({ where, data }: any) => {
        if (m.state.failReturnUpdate > 0 && data.refundId !== undefined) {
          m.state.failReturnUpdate--;
          throw new Error("DB connection lost");
        }
        const r = m.state.returns.find((x: any) => m.matches(x, where));
        return m.applyData(r, data);
      },
    },
    settlement: { ...m.table("settlements"), findFirst: async () => m.state.settlements[0] ?? null },
    refundClaim: {
      findUnique: async ({ where }: any) => m.state.claims.find((c: any) => c.reversalKey === where.reversalKey) ?? null,
      findMany: async ({ where }: any) => m.state.claims.filter((c: any) => m.matches(c, where)),
      create: async ({ data }: any) => {
        if (m.state.claims.some((c: any) => c.reversalKey === data.reversalKey)) throw Object.assign(new Error("unique"), { code: "P2002" });
        const row = { id: `c${++m.state.seq}`, createdAt: new Date(), providerId: null, ...data };
        m.state.claims.push(row);
        return row;
      },
      updateMany: async ({ where, data }: any) => {
        if (data.status === "DONE" && m.state.failClaimDone) throw new Error("DB down");
        const rows = m.state.claims.filter((c: any) => {
          if (c.reversalKey !== where.reversalKey) return false;
          if (where.status && c.status !== where.status) return false;
          if (where.OR) {
            return where.OR.some((w: any) => ("leaseUntil" in w && (w.leaseUntil === null ? c.leaseUntil == null : c.leaseUntil && c.leaseUntil < w.leaseUntil.lt)));
          }
          return true;
        });
        rows.forEach((c: any) => m.applyData(c, data));
        return { count: rows.length };
      },
    },
    orderRewardGrant: {
      findUnique: async ({ where }: any) => m.state.grants.find((g: any) => g.orderId === where.orderId) ?? null,
      updateMany: async ({ where, data }: any) => {
        const rows = m.state.grants.filter(
          (g: any) => g.id === where.id && (!where.status || g.status === where.status) && (where.ptsGranted === undefined || g.ptsGranted === where.ptsGranted)
        );
        rows.forEach((g: any) => m.applyData(g, data));
        return { count: rows.length };
      },
      update: async ({ where, data }: any) => m.applyData(m.state.grants.find((g: any) => g.orderId === where.orderId), data),
    },
    userWallet: { findUnique: async ({ where }: any) => m.state.wallets[where.userId] ?? null },
    notification: { create: async ({ data }: any) => void m.state.notifications.push(data) },
    $queryRaw: async () => [],
  };
  fake.$transaction = async (cb: any) => {
    const snap = structuredClone({
      orders: m.state.orders, items: m.state.items, returns: m.state.returns, claims: m.state.claims, grants: m.state.grants,
      wallets: m.state.wallets, ledgerKeys: [...m.state.ledgerKeys],
    });
    try {
      return await cb(fake);
    } catch (e) {
      Object.assign(m.state, { ...snap, ledgerKeys: new Set(snap.ledgerKeys) });
      throw e;
    }
  };
  return { prisma: fake };
});

vi.mock("../../services/wallet.service", () => ({
  walletService: {
    creditCash: async (userId: string, paise: number, _t: any, opts: any) => {
      if (m.state.ledgerKeys.has(opts.idempotencyKey)) return { duplicate: true };
      m.state.ledgerKeys.add(opts.idempotencyKey);
      m.state.credits.push({ userId, paise, pool: opts.pool, key: opts.idempotencyKey });
      return {};
    },
    creditPoints: async () => ({}),
  },
  applyEntryTx: async (_tx: any, input: any) => {
    if (m.state.ledgerKeys.has(input.idempotencyKey)) return { duplicate: true };
    m.state.ledgerKeys.add(input.idempotencyKey);
    const w = m.state.wallets[input.userId];
    w.ciPoints += input.pointsDelta ?? 0;
    w.cashPaise += input.cashPaiseDelta ?? 0;
    return { wallet: w };
  },
}));
const rzState = vi.hoisted(() => ({ createOrder: null as any }));
vi.mock("../../services/razorpay.service", () => ({
  razorpayService: {
    refundPayment: async (paymentId: string, paise: number, notes: any) => {
      if (m.state.failNextRefund) {
        m.state.failNextRefund = false;
        return { success: false, error: "gateway timeout" };
      }
      const r = { id: `rfnd_${m.state.razorpayRefunds.length + 1}`, paymentId, paise, notes };
      m.state.razorpayRefunds.push(r);
      return { success: true, refundId: r.id };
    },
    findRefundByReversalKey: async (paymentId: string, key: string) => {
      const r = m.state.razorpayRefunds.find((x: any) => x.paymentId === paymentId && x.notes.reversalKey === key);
      return r ? { refundId: r.id, amountPaise: r.paise } : null;
    },
    fetchRefundableRemainder: async () => null,
    createOrder: async (d: any) => ({ order_id: "order_x", amount: d.amount, currency: "INR", key_id: "k" }),
  },
}));
vi.mock("../../services/razorpayRoute.service", () => ({
  razorpayRouteService: {
    reverseTransfer: async (id: string, amount: number | undefined, _r: string, notes: any) => {
      m.state.transfersReversed.push({ id, amount, key: notes?.reversalKey });
      return { success: true, reversalId: `rev_${m.state.transfersReversed.length}` };
    },
    findReversalByKey: async () => null,
  },
}));
vi.mock("../../services/mallCashback.service", () => ({
  getMallCashbackUsedForOrder: async () => m.state.cashbackUsed,
  restoreMallCashbackForOrder: async () => m.state.cashbackUsed,
}));
vi.mock("../../services/orderReversalHooks.service", () => ({ onOrderReversed: async (id: string) => void m.state.hooks.push(id) }));
vi.mock("../../services/reversePickup.service", () => ({
  bookReversePickup: async () => ({ reverseAwb: "AWB1", courier: "X" }),
  ReversePickupError: class extends Error {},
}));
vi.mock("../../services/shipway.service", () => ({ shipwayService: {}, inferIndianStateFromPincode: () => "" }));
vi.mock("../../services/meta-whatsapp.service", () => ({ metaWhatsAppService: {} }));
vi.mock("../../utils/userNotifications", () => ({ createUserNotificationSafely: async () => null }));

import { prisma } from "../../config/prisma";
import { issueRefundOnce } from "../../services/refundClaim.service";
import { settleOrderCancellation, settleReturnReversal, settleRtoReversal, SettlementMissingError } from "../../services/orderSettlement.service";
import { releaseGrantPortion, parseReturnPolicy, getReturnWindowDays } from "../../services/orderRewardLock.service";
import { availableReturnQty, exchangeDeltaPaise, isOrderFullyReturned, planItemReturn } from "../../services/returnMath";
import { buildItemFlags, computeCashRefundRupees, evaluateExchangeEligibility, evaluateReturnEligibility } from "../../services/returnEligibility.service";
import { returnSlaAction } from "../../cron/return-seller-sla.cron";
import { approveExchangeRequest, createExchange, declineExchangeRequest } from "../../controllers/returns.controller";

const DAY = 86_400_000;
const delivered = (days: number, policy = "7_DAY_RETURN", extra: any = {}) => ({
  status: "DELIVERED",
  deliveredAt: new Date(Date.now() - days * DAY),
  rewardLockedAt: null,
  isPointsRedemption: false,
  items: [{ product: { returnPolicy: policy } }],
  ...extra,
});

describe("return policy parser (single source)", () => {
  it("classifies policies", () => {
    expect(parseReturnPolicy("7_DAY_RETURN")).toEqual({ kind: "RETURN", days: 7 });
    expect(parseReturnPolicy("15-Day")).toEqual({ kind: "RETURN", days: 15 });
    expect(parseReturnPolicy(null)).toEqual({ kind: "RETURN", days: null });
    for (const p of ["NON_RETURNABLE", "NO_RETURN", "No Return", "non-returnable"]) expect(parseReturnPolicy(p).kind).toBe("NO_RETURN");
    expect(parseReturnPolicy("EXCHANGE_ONLY").kind).toBe("EXCHANGE_ONLY");
    expect(parseReturnPolicy("7_DAY_EXCHANGE")).toEqual({ kind: "EXCHANGE_ONLY", days: 7 });
  });
  it("window days: longest returnable policy; exchange-only / no-return are not protected for returns", () => {
    expect(getReturnWindowDays({ items: [{ product: { returnPolicy: "EXCHANGE_ONLY" } }] })).toBe(0);
    expect(getReturnWindowDays({ items: [{ product: { returnPolicy: "NO_RETURN" } }, { product: { returnPolicy: "10_DAY_RETURN" } }] })).toBe(10);
  });
});

describe("return eligibility", () => {
  it("allows a delivered order inside its window and honours longer policies", () => {
    expect(evaluateReturnEligibility(delivered(3), {}).ok).toBe(true);
    const late = evaluateReturnEligibility(delivered(10), {});
    expect(late.ok === false && late.code).toBe("RETURN_WINDOW_CLOSED");
    expect(evaluateReturnEligibility(delivered(10, "15_DAY_RETURN"), {}).ok).toBe(true);
  });
  it("needs deliveredAt (no sliding updatedAt fallback)", () => {
    const r = evaluateReturnEligibility({ ...delivered(0), deliveredAt: null, updatedAt: new Date() } as any, {});
    expect(r.ok === false && r.code).toBe("DELIVERY_DATE_MISSING");
  });
  it("rejects NON_RETURNABLE / NO_RETURN / exchange-only", () => {
    for (const p of ["NON_RETURNABLE", "NO_RETURN", "7_DAY_EXCHANGE"]) {
      const r = evaluateReturnEligibility(delivered(1, p), {});
      expect(r.ok === false && r.code).toBe("RETURN_NOT_ALLOWED");
    }
  });
  it("rejects reward-locked, C-Cart and non-delivered orders", () => {
    const code = (o: any) => {
      const r = evaluateReturnEligibility(o, {});
      return r.ok ? "OK" : r.code;
    };
    expect(code(delivered(1, "7_DAY_RETURN", { rewardLockedAt: new Date() }))).toBe("REWARD_LOCKED");
    expect(code(delivered(1, "7_DAY_RETURN", { isPointsRedemption: true }))).toBe("C_CART_NO_RETURN");
    expect(code(delivered(1, "7_DAY_RETURN", { status: "SHIPPED" }))).toBe("RETURN_USE_CANCEL");
    expect(code(delivered(1, "7_DAY_RETURN", { status: "RETURNED" }))).toBe("RETURN_NOT_DELIVERED");
  });
  it("is per item: open / already returned units are counted", () => {
    const code = (item: any, quantity?: number) => {
      const r = evaluateReturnEligibility(delivered(1), { item, quantity });
      return r.ok ? "OK" : r.code;
    };
    expect(code({ quantity: 3, returnedQty: 0, openQty: 0 }, 3)).toBe("OK");
    expect(code({ quantity: 3, returnedQty: 1, openQty: 1 }, 2)).toBe("RETURN_QTY_EXCEEDED");
    expect(code({ quantity: 2, returnedQty: 0, openQty: 2 })).toBe("RETURN_ALREADY_OPEN");
    expect(code({ quantity: 2, returnedQty: 2, openQty: 0 })).toBe("RETURN_ALREADY_RETURNED");
    expect(code({ quantity: 2, returnedQty: 0, openQty: 0 }, 0)).toBe("RETURN_QTY_INVALID");
    expect(availableReturnQty({ quantity: 3, returnedQty: 1 }, 1)).toBe(1);
    expect(isOrderFullyReturned([{ quantity: 2, returnedQty: 2 }, { quantity: 1, returnedQty: 0 }])).toBe(false);
  });
  it("item flags for the app", () => {
    const f = buildItemFlags({ ...delivered(2), exchangeCount: 0 } as any, { quantity: 1, returnedQty: 0, openQty: 0, product: { returnPolicy: "7_DAY_RETURN" } });
    expect(f).toMatchObject({ canReturn: true, canExchange: true, returnWindowEnded: false, returnPolicy: "7-day return" });
    const old = buildItemFlags({ ...delivered(9), exchangeCount: 2 } as any, { quantity: 1, returnedQty: 0, product: { returnPolicy: "7_DAY_RETURN" } });
    expect(old).toMatchObject({ canReturn: false, canExchange: false, returnWindowEnded: true, returnCode: "RETURN_WINDOW_CLOSED", exchangeCode: "EXCHANGE_LIMIT_REACHED" });
  });
});

describe("exchange eligibility cap", () => {
  it("allows 0 and 1 prior exchanges, blocks the 3rd, still allowed when reward-locked, EXCHANGE_ONLY allowed", () => {
    expect(evaluateExchangeEligibility(delivered(1, "7_DAY_RETURN", { exchangeCount: 0 })).ok).toBe(true);
    expect(evaluateExchangeEligibility(delivered(1, "7_DAY_RETURN", { exchangeCount: 1, rewardLockedAt: new Date() })).ok).toBe(true);
    const r = evaluateExchangeEligibility(delivered(1, "7_DAY_RETURN", { exchangeCount: 2 }));
    expect(r.ok === false && r.code).toBe("EXCHANGE_LIMIT_REACHED");
    expect(evaluateExchangeEligibility(delivered(1, "EXCHANGE_ONLY")).ok).toBe(true);
    expect(evaluateExchangeEligibility(delivered(1, "NON_RETURNABLE")).ok).toBe(false);
    expect(evaluateExchangeEligibility(delivered(9)).ok).toBe(false);
  });
});

describe("refund math (pure)", () => {
  const base = { orderTotalPaise: 110000, itemsSubtotalPaise: 110000, cashbackUsedPaise: 11000 };
  it("old whole-order helper: total minus cashback, never a client value", () => {
    expect(computeCashRefundRupees(1000, 200)).toBe(800);
    expect(computeCashRefundRupees(100, 500)).toBe(0);
  });
  it("partial return: line total minus proportional cashback; the last return takes the remainder so sums are exact", () => {
    const a = planItemReturn({ ...base, lineTotalPaise: 50000, returnedValueBeforePaise: 0, cashbackRestoredBeforePaise: 0, transferTotalPaise: 90000 });
    expect(a).toMatchObject({ isFinal: false, cashbackSharePaise: 5000, originalRefundPaise: 45000, transferReversePaise: 40909, rewardNum: 50000, rewardDen: 110000 });
    const b = planItemReturn({
      ...base, lineTotalPaise: 60000, returnedValueBeforePaise: 50000, cashbackRestoredBeforePaise: 5000, transferTotalPaise: 90000, transferReversedBeforePaise: 40909,
    });
    expect(b).toMatchObject({ isFinal: true, cashbackSharePaise: 6000, originalRefundPaise: 54000, transferReversePaise: 49091 });
    expect(a.originalRefundPaise + b.originalRefundPaise).toBe(110000 - 11000);
    expect(a.transferReversePaise + b.transferReversePaise).toBe(90000);
  });
  it("shipping / extra charges are refunded only with the final return", () => {
    const i = { orderTotalPaise: 105000, itemsSubtotalPaise: 100000, cashbackUsedPaise: 0 };
    expect(planItemReturn({ ...i, lineTotalPaise: 40000, returnedValueBeforePaise: 0, cashbackRestoredBeforePaise: 0 }).originalRefundPaise).toBe(40000);
    expect(planItemReturn({ ...i, lineTotalPaise: 60000, returnedValueBeforePaise: 40000, cashbackRestoredBeforePaise: 0 }).originalRefundPaise).toBe(65000);
    expect(planItemReturn({ ...i, lineTotalPaise: 100000, returnedValueBeforePaise: 0, cashbackRestoredBeforePaise: 0 }).originalRefundPaise).toBe(105000);
  });
  it("cannot return more value than remains", () => {
    expect(() => planItemReturn({ ...base, lineTotalPaise: 60000, returnedValueBeforePaise: 60000, cashbackRestoredBeforePaise: 0 })).toThrow();
  });
  it("exchange price delta uses the item, not the order total", () => {
    expect(exchangeDeltaPaise(500, 700, 2)).toBe(40000);
    expect(exchangeDeltaPaise(500, 450, 1)).toBe(-5000);
  });
  it("later return accounts for exchange delta: downgrade refunded earlier is not paid twice, upgrade goes to the delta payment", () => {
    const i = { ...base, orderTotalPaise: 50000, itemsSubtotalPaise: 50000, cashbackUsedPaise: 0, lineTotalPaise: 50000, returnedValueBeforePaise: 0, cashbackRestoredBeforePaise: 0 };
    expect(planItemReturn({ ...i, exchangeNetDeltaPaise: -5000 }).originalRefundPaise).toBe(45000);
    const up = planItemReturn({ ...i, exchangeNetDeltaPaise: 20000 });
    expect(up.originalRefundPaise).toBe(50000);
    expect(up.deltaRefundPaise).toBe(20000);
  });
});

describe("return SLA", () => {
  it("reminds at 24h and escalates at 48h, once each", () => {
    const now = new Date();
    const mk = (h: number, extra: any = {}) => ({ createdAt: new Date(now.getTime() - h * 3_600_000), sellerReminderAt: null, escalatedAt: null, ...extra });
    expect(returnSlaAction(mk(5), now)).toBe("NONE");
    expect(returnSlaAction(mk(25), now)).toBe("REMIND");
    expect(returnSlaAction(mk(25, { sellerReminderAt: now }), now)).toBe("NONE");
    expect(returnSlaAction(mk(49, { sellerReminderAt: now }), now)).toBe("ESCALATE");
    expect(returnSlaAction(mk(49, { escalatedAt: now }), now)).toBe("NONE");
  });
});

// ── DB-backed logic with the in-memory fake ───────────────────────────────────────────────────────────────
const seedOrder = () => {
  m.reset();
  const s = m.state;
  s.orders.o1 = {
    id: "o1", orderNumber: "order_ABC", userId: "u1", sellerId: "sel1", totalAmount: 1100, status: "DELIVERED",
    deliveredAt: new Date(Date.now() - DAY), rewardLockedAt: null, exchangeCount: 0, isPointsRedemption: false, customerName: "Asha",
  };
  s.items.push(
    { id: "iA", orderId: "o1", productId: "pA", unitPrice: 500, quantity: 1, returnedQty: 0, variantId: null },
    { id: "iB", orderId: "o1", productId: "pB", unitPrice: 300, quantity: 2, returnedQty: 0, variantId: null }
  );
  s.settlements.push({
    id: "s1", orderId: "o1", razorpayPaymentId: "pay_1", razorpayTransferId: "trf_1", transferStatus: "ON_HOLD", netPayable: 900, grossSales: 1100, ledgerBreakdown: {},
  });
  s.grants.push({
    id: "g1", userId: "u1", orderId: "o1", ptsGranted: 600, cashPaiseGranted: 1100, ptsConsumed: 0, cashPaiseConsumed: 0, ptsUnrecovered: 0, cashPaiseUnrecovered: 0, status: "ACTIVE",
  });
  s.wallets.u1 = { userId: "u1", ciPoints: 1000, cashPaise: 5000 };
  s.cashbackUsed = 110; // ₹110 Mall cashback discount
};
const addReturn = (id: string, orderItemId: string, productId: string, quantity: number, unit: number) =>
  m.state.returns.push({
    id, orderId: "o1", orderItemId, productId, quantity, lineTotal: unit * quantity, status: "APPROVED", isExchange: false, settledAt: null,
    rewardsReversedAt: null, settlementPlan: null, cashRefunded: 0, cashbackRestored: 0, refundId: null,
  });
const order = () => m.state.orders.o1;

describe("per-item return settlement", () => {
  beforeEach(seedOrder);

  it("partial return refunds only that item (minus cashback share), claws back its reward share, reverses its transfer share", async () => {
    addReturn("r1", "iA", "pA", 1, 500);
    const out = await settleReturnReversal(order(), "r1");
    expect(out.isFinal).toBe(false);
    expect(m.state.razorpayRefunds).toHaveLength(1);
    expect(m.state.razorpayRefunds[0]).toMatchObject({ paymentId: "pay_1", paise: 45000 });
    expect(m.state.razorpayRefunds[0].notes.reversalKey).toBe("RETURN:r1");
    expect(m.state.credits).toEqual([{ userId: "u1", paise: 5000, pool: "MAIN", key: "ORDER_REVERSAL_CASHBACK:RETURN:r1" }]);
    // rewards: 50000/110000 of 600 pts = 272, grant shrinks, stays ACTIVE (consumed fields untouched)
    expect(m.state.grants[0]).toMatchObject({ status: "ACTIVE", ptsGranted: 328, ptsConsumed: 0 });
    expect(m.state.wallets.u1.ciPoints).toBe(1000 - 272);
    expect(m.state.transfersReversed).toEqual([{ id: "trf_1", amount: 40909, key: "RETURN:r1:TRANSFER" }]);
    expect(m.state.settlements[0].transferStatus).toBe("ON_HOLD"); // not fully reversed
    expect(m.state.hooks).toEqual([]); // referral reversal only when the whole order is back
  });

  it("the second (final) return settles the remainder exactly", async () => {
    addReturn("r1", "iA", "pA", 1, 500);
    addReturn("r2", "iB", "pB", 2, 300);
    await settleReturnReversal(order(), "r1");
    const out = await settleReturnReversal(order(), "r2");
    expect(out.isFinal).toBe(true);
    expect(m.state.razorpayRefunds.map((r: any) => r.paise)).toEqual([45000, 54000]);
    expect(m.state.grants[0]).toMatchObject({ status: "REVERSED" });
    expect(m.state.transfersReversed.reduce((s: number, t: any) => s + t.amount, 0)).toBe(90000);
    expect(m.state.settlements[0].transferStatus).toBe("REVERSED");
    expect(m.state.hooks).toEqual(["o1"]);
  });

  it("double approve / double settle is idempotent, including concurrent calls", async () => {
    addReturn("r1", "iA", "pA", 1, 500);
    const results = await Promise.allSettled([settleReturnReversal(order(), "r1"), settleReturnReversal(order(), "r1")]);
    await settleReturnReversal(order(), "r1").catch(() => null);
    expect(results.some((r) => r.status === "fulfilled")).toBe(true);
    expect(m.state.razorpayRefunds).toHaveLength(1);
    expect(m.state.transfersReversed).toHaveLength(1);
    expect(m.state.credits).toHaveLength(1);
    expect(m.state.grants[0].ptsGranted).toBe(328);
    const again = await settleReturnReversal(order(), "r1");
    expect(again.alreadyReversed).toBe(true);
    expect(m.state.razorpayRefunds).toHaveLength(1);
  });

  it("refund retry after a DB failure (crash after Razorpay refunded) never refunds twice", async () => {
    addReturn("r1", "iA", "pA", 1, 500);
    m.state.failReturnUpdate = 1; // persisting Return.refundId fails right after the refund succeeded
    await expect(settleReturnReversal(order(), "r1")).rejects.toThrow("DB connection lost");
    expect(m.state.razorpayRefunds).toHaveLength(1);
    const ok = await settleReturnReversal(order(), "r1");
    expect(ok.cashRefundId).toBe("rfnd_1");
    expect(m.state.razorpayRefunds).toHaveLength(1);
    expect(m.state.transfersReversed).toHaveLength(1);
    expect(m.state.credits).toHaveLength(1);
  });

  it("claim never reaches DONE (DB down): the retry finds the refund at Razorpay by notes.reversalKey and reuses it", async () => {
    m.state.failClaimDone = true;
    const first = await issueRefundOnce({ paymentId: "pay_1", amountPaise: 1000, reversalKey: "K1", orderId: "o1" });
    expect(first.success).toBe(true);
    expect(m.state.claims[0].status).toBe("CLAIMED");
    m.state.failClaimDone = false;
    m.state.claims[0].leaseUntil = new Date(Date.now() - 1000); // lease expired (crashed worker)
    const second = await issueRefundOnce({ paymentId: "pay_1", amountPaise: 1000, reversalKey: "K1", orderId: "o1" });
    expect(second).toMatchObject({ success: true, providerId: "rfnd_1", reused: true });
    expect(m.state.razorpayRefunds).toHaveLength(1);
    expect(m.state.claims[0].status).toBe("DONE");
  });

  it("a live lease serialises concurrent attempts, and a failed refund call can be retried", async () => {
    m.state.failNextRefund = true;
    const failed = await issueRefundOnce({ paymentId: "pay_1", amountPaise: 1000, reversalKey: "K2", orderId: "o1" });
    expect(failed.success).toBe(false);
    const retried = await issueRefundOnce({ paymentId: "pay_1", amountPaise: 1000, reversalKey: "K2", orderId: "o1" });
    expect(retried.success).toBe(true);
    expect(m.state.razorpayRefunds).toHaveLength(1);
    m.state.claims.push({
      id: "cx", reversalKey: "K3", kind: "REFUND", targetId: "pay_1", orderId: "o1", amountPaise: 5, status: "CLAIMED",
      leaseUntil: new Date(Date.now() + 60_000), attempts: 1,
    });
    await expect(issueRefundOnce({ paymentId: "pay_1", amountPaise: 5, reversalKey: "K3", orderId: "o1" })).rejects.toThrow(/already being processed/);
  });

  it("multi-seller payment: an order can't be refunded beyond what it paid", async () => {
    await issueRefundOnce({ paymentId: "pay_1", amountPaise: 60000, reversalKey: "A", orderId: "o1", orderCapPaise: 99000 });
    await expect(issueRefundOnce({ paymentId: "pay_1", amountPaise: 40000, reversalKey: "B", orderId: "o1", orderCapPaise: 99000 })).rejects.toThrow(/exceed/);
    expect(m.state.razorpayRefunds).toHaveLength(1);
  });

  it("throws (not a silent zero refund) when no settlement row exists", async () => {
    addReturn("r1", "iA", "pA", 1, 500);
    m.state.settlements.length = 0;
    await expect(settleReturnReversal(order(), "r1")).rejects.toBeInstanceOf(SettlementMissingError);
    expect(m.state.razorpayRefunds).toHaveLength(0);
  });
});

describe("cancel / RTO (Shipway CAN webhook uses settleOrderCancellation)", () => {
  beforeEach(seedOrder);

  it("a Shipway cancel refunds the buyer once (retries are no-ops) and reverses the payout", async () => {
    order().status = "CANCELLED";
    await settleOrderCancellation(order(), "Cancelled via Shipway (CAN)");
    await settleOrderCancellation(order(), "Cancelled via Shipway (CAN)");
    expect(m.state.razorpayRefunds).toHaveLength(1);
    expect(m.state.razorpayRefunds[0].notes.reversalKey).toBe("CANCEL:o1");
    expect(m.state.settlements[0].transferStatus).toBe("REVERSED");
    expect(m.state.grants[0].status).toBe("REVERSED");
  });

  it("a cancel with no settlement row is flagged, not reported as a successful ₹0 refund", async () => {
    m.state.settlements.length = 0;
    await expect(settleOrderCancellation(order(), "x")).rejects.toBeInstanceOf(SettlementMissingError);
  });

  it("RTO of an order whose rewards were already withdrawn records the consumed part as unrecovered", async () => {
    Object.assign(m.state.grants[0], { ptsConsumed: 200, cashPaiseConsumed: 300 });
    order().status = "RETURNED";
    await settleRtoReversal(order());
    await settleRtoReversal(order());
    expect(m.state.grants[0]).toMatchObject({ status: "REVERSED", ptsUnrecovered: 200, cashPaiseUnrecovered: 300 });
    expect(m.state.wallets.u1.ciPoints).toBe(1000 - 400); // only the untouched 400 pts clawed back
    expect(m.state.razorpayRefunds).toHaveLength(1);
  });

  it("releaseGrantPortion shrinks granted, leaves consumed alone, and the final portion reverses fully", async () => {
    Object.assign(m.state.grants[0], { ptsConsumed: 100 });
    const part = await releaseGrantPortion("o1", 1, 2, prisma as any);
    expect(part).toMatchObject({ points: 250, full: false }); // half of the 500 unconsumed
    expect(m.state.grants[0]).toMatchObject({ ptsGranted: 350, ptsConsumed: 100, status: "ACTIVE" });
    const rest = await releaseGrantPortion("o1", 5, 5, prisma as any);
    expect(rest).toMatchObject({ points: 250, full: true });
    expect(m.state.grants[0].status).toBe("REVERSED");
  });
});

describe("exchange: cap of 2 is reachable and enforced (controller, real logic)", () => {
  const call = async (body: any) => {
    const req: any = { user: { id: "u1" }, body };
    const res: any = {
      statusCode: 200, body: null,
      status(c: number) { this.statusCode = c; return this; },
      json(b: any) { this.body = b; return this; },
    };
    await (createExchange as any)(req, res, (e: any) => { throw e; });
    return res;
  };
  const product = (price: number) => ({ id: "pNew", name: "New", price, sellerId: "sel1", variants: [] });
  beforeEach(() => {
    seedOrder();
    m.state.product = product(500); // equal-value swap of item A: no payment, no refund
  });

  it("two exchanges succeed with the order staying DELIVERED, the third is refused, and seller approve/decline updates state", async () => {
    const body = { orderId: "o1", productId: "pA", newProductId: "pNew", reason: "size" };
    const a = await call(body);
    expect(a.statusCode).toBe(201);
    expect(order().status).toBe("DELIVERED");
    expect(order().exchangeCount).toBe(1);
    expect(a.body.data.status).toBe("REQUESTED");
    const appA = await approveExchangeRequest(a.body.data.id);
    expect(appA.ok).toBe(true);
    expect(appA.data.status).toBe("APPROVED");

    const b = await call(body);
    expect(b.statusCode).toBe(201);
    expect(order().exchangeCount).toBe(2);
    expect(b.body.exchangesLeft).toBe(0);
    const c = await call({ ...body, productId: "pB" });
    expect(c.statusCode).toBe(409);
    expect(c.body.code).toBe("EXCHANGE_LIMIT_REACHED");
    expect(order().exchangeCount).toBe(2);

    // Seller declines the second pending exchange -> releases slot and sets REJECTED
    const decB = await declineExchangeRequest(b.body.data.id);
    expect(decB.ok).toBe(true);
    expect(decB.data.status).toBe("REJECTED");
    expect(order().exchangeCount).toBe(1);
    expect(m.state.returns.filter((r: any) => r.isExchange && r.status === "APPROVED")).toHaveLength(1);
  });

  it("an upgrade asks for payment of the ITEM price difference before anything is recorded", async () => {
    m.state.product = product(700);
    const r = await call({ orderId: "o1", productId: "pB", newProductId: "pNew" });
    expect(r.statusCode).toBe(402);
    expect(r.body.code).toBe("EXCHANGE_PAYMENT_REQUIRED");
    expect(r.body.amountPaise).toBe(80000); // (700-300) * qty 2, not based on the 1100 order total
    expect(order().exchangeCount).toBe(0);
    expect(m.state.returns).toHaveLength(0);
  });

  it("a failed downgrade refund on approval keeps status REQUESTED; the retry refunds exactly the item difference once and approves", async () => {
    m.state.product = product(400);
    m.state.failNextRefund = true;
    const r = await call({ orderId: "o1", productId: "pA", newProductId: "pNew" });
    expect(r.statusCode).toBe(201);
    expect(r.body.data.status).toBe("REQUESTED");
    expect(order().exchangeCount).toBe(1);

    const failApprove = await approveExchangeRequest(r.body.data.id);
    expect(failApprove.ok).toBe(false);
    expect(failApprove.code).toBe("EXCHANGE_REFUND_FAILED");
    expect(m.state.returns.filter((x: any) => x.status === "APPROVED")).toHaveLength(0);

    const ok = await approveExchangeRequest(r.body.data.id);
    expect(ok.ok).toBe(true);
    expect(ok.data.status).toBe("APPROVED");
    expect(m.state.razorpayRefunds).toHaveLength(1);
    expect(m.state.razorpayRefunds[0].paise).toBe(10000);
    expect(order().exchangeCount).toBe(1);
  });
});
