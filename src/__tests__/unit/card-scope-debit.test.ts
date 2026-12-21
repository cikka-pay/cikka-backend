import { describe, it, expect, vi, beforeEach } from "vitest";

const db = vi.hoisted(() => {
  const cards: any[] = [];
  const match = (c: any, w: any): boolean => {
    return Object.entries(w).every(([k, v]: any) => {
      if (k === "OR") return v.some((x: any) => match(c, x));
      if (k === "AND") return v.every((x: any) => match(c, x));
      if (v && typeof v === "object" && "equals" in v) return String(c[k]).toLowerCase() === String(v.equals).toLowerCase();
      return c[k] === v;
    });
  };
  const prisma = {
    userSavedCard: {
      findMany: vi.fn(async ({ where }: any) => cards.filter((c) => match(c, where))),
      findUnique: vi.fn(async ({ where }: any) => cards.find((c) => c.razorpayTokenId === where.razorpayTokenId) ?? null),
      // The save path's dedupe lookup uses AND + case-insensitive filters this tiny matcher does not model: treat as no duplicate.
      findFirst: vi.fn(async ({ where }: any) => (where?.AND ? null : cards.find((c) => match(c, where)) ?? null)),
      count: vi.fn(async () => 0),
      updateMany: vi.fn(async () => ({ count: 0 })),
      update: vi.fn(async ({ where, data }: any) => { const c = cards.find((x) => x.id === where.id); Object.assign(c, data); return c; }),
      create: vi.fn(async ({ data }: any) => { const c = { id: `id_${cards.length + 1}`, status: "ACTIVE", ...data }; cards.push(c); return c; }),
    },
    user: { findUnique: vi.fn(async () => ({ phone: "9876543210" })) },
  };
  const rzp = {
    fetchPaymentDetails: vi.fn(),
    fetchCustomerTokens: vi.fn(async () => []),
    deleteCustomerToken: vi.fn(async () => true),
    ensureCustomer: vi.fn(async () => "cust_ABCDEFGHIJ1"),
  };
  return { cards, prisma, rzp };
});
vi.mock("../../config/prisma", () => ({ prisma: db.prisma }));
vi.mock("../../config/env", () => ({ config: { isProduction: false, razorpayKeyId: "k", razorpayKeySecret: "s" } }));
vi.mock("../../services/razorpay.service", () => ({ razorpayService: db.rzp }));

import { razorpayTokenService, DebitNotAllowedInPayError, normalizeCardType } from "../../services/razorpayToken.service";
import { getSavedCardsHandler, saveCardTokenHandler } from "../../controllers/cards.controller";

const mkRes = () => { const r: any = { code: 200 }; r.status = (c: number) => { r.code = c; return r; }; r.json = (b: any) => { r.body = b; return r; }; return r; };
const pay = (type: string | undefined, id = "pay_1") => ({
  status: "captured", captured: true, method: "card", token_id: "token_ABC123", customer_id: "cust_ABCDEFGHIJ1",
  card: { last4: "4242", network: "Visa", issuer: "HDFC", type, expiry_month: "5", expiry_year: "2030" },
});
const sync = (extra: any) => razorpayTokenService.syncTokenFromPayment({ userId: "u1", phone: "9876543210", paymentId: "pay_1", ...extra });

beforeEach(() => { db.cards.length = 0; vi.clearAllMocks(); });

describe("Mall payment save rules (type x tick)", () => {
  it("debit + tick => saved MALL only, cardType from Razorpay", async () => {
    db.rzp.fetchPaymentDetails.mockResolvedValue(pay("debit"));
    const r: any = await sync({ purpose: "MALL", saveRequested: true });
    expect(r.savedFor).toBe("MALL");
    expect(r.cardType).toBe("debit");
  });
  it("prepaid + tick => MALL; unknown + tick => MALL", async () => {
    db.rzp.fetchPaymentDetails.mockResolvedValue(pay("prepaid"));
    expect(((await sync({ purpose: "MALL", saveRequested: true })) as any).savedFor).toBe("MALL");
    db.cards.length = 0;
    db.rzp.fetchPaymentDetails.mockResolvedValue(pay(undefined));
    const u: any = await sync({ purpose: "MALL", saveRequested: true });
    expect(u.savedFor).toBe("MALL");
    expect(u.cardType).toBe("unknown");
  });
  it("debit without tick => nothing saved and the Razorpay token is deleted", async () => {
    db.rzp.fetchPaymentDetails.mockResolvedValue(pay("debit"));
    expect(await sync({ purpose: "MALL", saveRequested: false })).toBeNull();
    expect(db.cards).toHaveLength(0);
    expect(db.rzp.deleteCustomerToken).toHaveBeenCalledWith("cust_ABCDEFGHIJ1", "token_ABC123");
  });
  it("credit without tick => nothing saved either", async () => {
    db.rzp.fetchPaymentDetails.mockResolvedValue(pay("credit"));
    expect(await sync({ purpose: "MALL" })).toBeNull();
    expect(db.cards).toHaveLength(0);
  });
  it("credit + tick => saved as PAY credit (today's behaviour kept)", async () => {
    db.rzp.fetchPaymentDetails.mockResolvedValue(pay("credit"));
    const r: any = await sync({ purpose: "MALL", saveRequested: true });
    expect(r.savedFor).toBe("PAY");
    expect(r.cardType).toBe("credit");
  });
  it("an already saved card paid 1-tap without tick is left untouched", async () => {
    db.cards.push({ id: "c1", userId: "u1", razorpayTokenId: "token_ABC123", status: "ACTIVE", cardType: "debit", savedFor: "MALL", last4: "4242" });
    db.rzp.fetchPaymentDetails.mockResolvedValue(pay("debit"));
    const r: any = await sync({ purpose: "MALL", saveRequested: false });
    expect(r.id).toBe("c1");
    expect(db.rzp.deleteCustomerToken).not.toHaveBeenCalled();
  });
});

describe("type is taken from Razorpay, not the client", () => {
  it("client claiming credit for a debit payment is ignored (no client type input on the sync path)", async () => {
    db.rzp.fetchPaymentDetails.mockResolvedValue(pay("debit"));
    const r: any = await sync({ purpose: "MALL", saveRequested: true, cardType: "credit", savedFor: "PAY" });
    expect(r.cardType).toBe("debit");
    expect(r.savedFor).toBe("MALL");
  });
  it("Cikka Pay tokenise with a debit card is rejected and the token revoked", async () => {
    db.rzp.fetchPaymentDetails.mockResolvedValue(pay("debit"));
    await expect(sync({ purpose: "PAY" })).rejects.toBeInstanceOf(DebitNotAllowedInPayError);
    expect(db.cards).toHaveLength(0);
    expect(db.rzp.deleteCustomerToken).toHaveBeenCalled();
  });
  it("normalizeCardType", () => {
    expect(["CREDIT", "Debit", "prepaid", "x", null].map(normalizeCardType)).toEqual(["credit", "debit", "prepaid", "unknown", "unknown"]);
  });
});

describe("POST /cards/save", () => {
  const call = async (body: any) => {
    const res = mkRes();
    await (saveCardTokenHandler as any)({ user: { id: "u1" }, body } as any, res, vi.fn());
    return res;
  };
  it("rejects a PAY-scope debit/prepaid card with DEBIT_NOT_ALLOWED_IN_PAY", async () => {
    for (const t of ["debit", "prepaid", "DEBIT"]) {
      const r = await call({ bankName: "HDFC Bank", last4: "1111", cardType: t });
      expect(r.code).toBe(400);
      expect(r.body.code).toBe("DEBIT_NOT_ALLOWED_IN_PAY");
    }
    expect(db.cards).toHaveLength(0);
  });
  it("credit => PAY; unknown/missing type => MALL-only", async () => {
    expect((await call({ bankName: "HDFC Bank", last4: "1111", cardType: "credit" })).body.card.savedFor).toBe("PAY");
    expect((await call({ bankName: "HDFC Bank", last4: "2222" })).body.card.savedFor).toBe("MALL");
  });
  it("explicit MALL scope may hold a debit card", async () => {
    const r = await call({ bankName: "HDFC Bank", last4: "3333", cardType: "debit", savedFor: "MALL" });
    expect(r.code).toBe(201);
    expect(r.body.card.savedFor).toBe("MALL");
  });
});

describe("GET /cards lists", () => {
  const row = (o: any) => ({ userId: "u1", status: "ACTIVE", razorpayTokenId: `token_${o.id}`, razorpayCustomerId: null, bankName: "B", cardNetwork: "Visa", last4: "1", isDefault: false, ...o });
  beforeEach(() => {
    db.cards.push(
      row({ id: "credit", cardType: "credit", savedFor: "PAY" }),
      row({ id: "debitMall", cardType: "debit", savedFor: "MALL" }),
      row({ id: "debitLegacyPay", cardType: "debit", savedFor: "PAY" }),
      row({ id: "unknownMall", cardType: "unknown", savedFor: "MALL" }),
    );
  });
  const get = async (query: any) => {
    const res = mkRes();
    await (getSavedCardsHandler as any)({ user: { id: "u1" }, query } as any, res, vi.fn());
    return res.body.cards.map((c: any) => c.id).sort();
  };
  it("default (Cikka Pay) returns only PAY credit cards", async () => {
    expect(await get({})).toEqual(["credit"]);
  });
  it("scope=mall returns credit and debit", async () => {
    expect(await get({ scope: "mall" })).toEqual(["credit", "debitLegacyPay", "debitMall", "unknownMall"]);
  });
});
