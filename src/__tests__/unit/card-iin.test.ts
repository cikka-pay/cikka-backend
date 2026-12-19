import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const db = vi.hoisted(() => {
  const cache = new Map<string, any>();
  const choices = new Map<string, any>();
  const users = new Map<string, any>();
  const k = (a: string, b: string) => `${a}|${b}`;
  const tx = {
    cardVariantChoiceUser: {
      findUnique: async ({ where: { userId_iin: w } }: any) => users.get(k(w.userId, w.iin)) ?? null,
      upsert: async ({ where: { userId_iin: w }, create, update }: any) => {
        const key = k(w.userId, w.iin);
        users.set(key, users.has(key) ? { ...users.get(key), ...update } : create);
      },
    },
    cardVariantChoice: {
      updateMany: async ({ where, data }: any) => {
        const r = choices.get(k(where.iin, where.artId));
        if (r && r.count > 0) r.count -= data.count.decrement;
      },
      upsert: async ({ where: { iin_artId: w }, create, update }: any) => {
        const key = k(w.iin, w.artId);
        const r = choices.get(key);
        if (r) r.count += update.count.increment; else choices.set(key, { ...create });
      },
    },
  };
  const prisma = {
    cardIinCache: {
      findUnique: vi.fn(async ({ where }: any) => cache.get(where.iin) ?? null),
      upsert: vi.fn(async ({ where, create }: any) => { cache.set(where.iin, create); }),
    },
    cardVariantChoice: {
      findMany: async ({ where }: any) =>
        [...choices.values()].filter((r) => r.iin === where.iin && r.count >= where.count.gte).sort((a, b) => b.count - a.count).slice(0, 3),
    },
    $transaction: async (fn: any) => fn(tx),
  };
  return { cache, choices, users, prisma };
});
vi.mock("../../config/prisma", () => ({ prisma: db.prisma }));
vi.mock("../../config/env", () => ({ config: { isProduction: false, razorpayKeyId: "k", razorpayKeySecret: "s" } }));

import { config } from "../../config/env";
import * as svc from "../../services/cardIin.service";
import { iinLookupHandler, variantChoiceHandler } from "../../controllers/cardIin.controller";
import { mapIssuerToBankId } from "../../constants/issuerBankMap";
import { createRateLimiter } from "../../middleware/rateLimit.middleware";

const rzp = { network: "Visa", type: "credit", sub_type: "consumer", issuer_code: "HDFC", issuer_name: "HDFC Bank", international: false };
const okRes = (b: any) => ({ ok: true, status: 200, json: async () => b });
const nfRes = { ok: false, status: 400, json: async () => ({ error: { reason: "iin_does_not_exist" } }) };
const badRes = { ok: false, status: 400, json: async () => ({ error: { reason: "feature_not_enabled" } }) };

function mkRes() {
  const r: any = { code: 200, body: undefined };
  r.status = (c: number) => { r.code = c; return r; };
  r.json = (b: any) => { r.body = b; return r; };
  return r;
}
const call = async (h: any, body: any, userId = "u1") => {
  const res = mkRes();
  await h({ body, user: { id: userId } } as any, res, (e: any) => { throw e; });
  return res;
};

let fetchMock: any;
beforeEach(() => {
  db.cache.clear(); db.choices.clear(); db.users.clear();
  svc._clearIinLru();
  db.prisma.cardIinCache.findUnique.mockClear();
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  (config as any).isProduction = false;
  delete process.env.CARD_IIN_ENABLED;
});
afterEach(() => vi.unstubAllGlobals());

describe("validation", () => {
  it.each(["12345", "123456789", "12345a", "4111111111111111", "", " 123456"])("rejects %j", async (v) => {
    const res = await call(iinLookupHandler, { iin: v });
    expect(res.code).toBe(400);
    expect(res.body.code).toBe("INVALID_IIN");
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("rejects non-string and never logs a 16-digit body", async () => {
    const spies = (["log", "warn", "error", "info"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    expect((await call(iinLookupHandler, { iin: 438628 })).code).toBe(400);
    const res = await call(iinLookupHandler, { iin: "4111111111111111" });
    expect(res.code).toBe(400);
    expect(JSON.stringify(res.body)).not.toContain("4111");
    for (const s of spies) expect(JSON.stringify(s.mock.calls)).not.toContain("4111");
    spies.forEach((s) => s.mockRestore());
  });
  it("variant-choice validates iin and artId", async () => {
    expect((await call(variantChoiceHandler, { iin: "4111111111111111", artId: "a" })).code).toBe(400);
    expect((await call(variantChoiceHandler, { iin: "438628", artId: "Bad Id" })).code).toBe(400);
    expect((await call(variantChoiceHandler, { iin: "438628", artId: "a".repeat(81) })).code).toBe(400);
    expect((await call(variantChoiceHandler, { iin: "438628", artId: "axis_neo" })).code).toBe(200);
  });
});

describe("razorpay + cache", () => {
  it("hit is cached: second call avoids Razorpay", async () => {
    fetchMock.mockResolvedValue(okRes(rzp));
    const a = await call(iinLookupHandler, { iin: "438628" });
    expect(a.body).toMatchObject({ success: true, network: "VISA", type: "credit", bankId: "hdfc", source: "RAZORPAY", suggestions: [] });
    svc._clearIinLru();
    const b = await call(iinLookupHandler, { iin: "438628" });
    expect(b.body.source).toBe("CACHE");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe("https://api.razorpay.com/v1/iins/438628");
  });
  it("not found is cached and maps to 404", async () => {
    fetchMock.mockResolvedValue(nfRes);
    expect((await call(iinLookupHandler, { iin: "000000" })).code).toBe(404);
    svc._clearIinLru();
    const r = await call(iinLookupHandler, { iin: "000000" });
    expect(r.body.code).toBe("IIN_NOT_FOUND");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it("unavailable is not cached, maps to 503, retries once", async () => {
    fetchMock.mockResolvedValue(badRes);
    const r = await call(iinLookupHandler, { iin: "438628" });
    expect(r.code).toBe(503);
    expect(r.body.code).toBe("IIN_UNAVAILABLE");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(db.cache.size).toBe(0);
    fetchMock.mockRejectedValue(new Error("net"));
    expect((await call(iinLookupHandler, { iin: "438628" })).code).toBe(503);
    expect(db.cache.size).toBe(0);
  });
  it("kill switch returns 503 without calling Razorpay", async () => {
    process.env.CARD_IIN_ENABLED = "false";
    const r = await call(iinLookupHandler, { iin: "438628" });
    expect(r.code).toBe(503);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("expired cache entries refetch", async () => {
    db.cache.set("438628", { iin: "438628", network: "VISA", type: "credit", subType: "consumer", issuerCode: "HDFC", issuerName: "HDFC Bank", international: false, notFound: false, fetchedAt: new Date(Date.now() - 91 * 864e5) });
    fetchMock.mockResolvedValue(okRes(rzp));
    expect((await call(iinLookupHandler, { iin: "438628" })).body.source).toBe("RAZORPAY");
  });
});

describe("dev mock", () => {
  it("8-digit test prefix returns DEV_MOCK without Razorpay", async () => {
    const r = await call(iinLookupHandler, { iin: "40000101" });
    expect(r.body).toMatchObject({ success: true, source: "DEV_MOCK", bankId: "axis", network: "VISA", type: "credit" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("6-digit test prefix is not mocked", async () => {
    fetchMock.mockResolvedValue(nfRes);
    expect((await call(iinLookupHandler, { iin: "400001" })).code).toBe(404);
  });
  it("never active in production", async () => {
    (config as any).isProduction = true;
    fetchMock.mockResolvedValue(nfRes);
    expect((await call(iinLookupHandler, { iin: "40000101" })).code).toBe(404);
  });
});

describe("issuer mapping", () => {
  it.each([["UTIB", "axis"], ["ICIC", "icici"], ["SBIN", "sbi"], ["KKBK", "kotak"], ["IDFB", "idfc"], ["RATN", "rbl"], ["BARB", "bob"], ["HDFC", "hdfc"]])("%s -> %s", (c, b) => {
    expect(mapIssuerToBankId(c, null)).toBe(b);
  });
  it("name fallback and unmapped", () => {
    expect(mapIssuerToBankId("ZZZZ", "BOBCARD Ltd")).toBe("bob");
    expect(mapIssuerToBankId(null, "kotak mahindra bank")).toBe("kotak");
    expect(mapIssuerToBankId("ZZZZ", "Some Co-op Bank")).toBeNull();
  });
});

describe("rate limit", () => {
  it("429 RATE_LIMITED after 30/min per user", () => {
    const lim = createRateLimiter({ windowMs: 60_000, max: 30, key: (r: any) => r.user.id, body: { success: false, code: "RATE_LIMITED" } });
    let next = 0;
    const res = mkRes(); res.setHeader = () => {};
    for (let i = 0; i < 31; i++) lim({ user: { id: "u" } } as any, res, () => { next++; });
    expect(next).toBe(30);
    expect(res.code).toBe(429);
    expect(res.body.code).toBe("RATE_LIMITED");
    let other = 0;
    lim({ user: { id: "v" } } as any, mkRes() as any, () => { other++; });
    expect(other).toBe(1);
  });
});

describe("variant suggestions", () => {
  it("threshold >= 2, one choice per user, changing moves vote", async () => {
    await call(variantChoiceHandler, { iin: "438628", artId: "axis_neo" }, "a");
    await call(variantChoiceHandler, { iin: "438628", artId: "axis_neo" }, "a"); // same user again: no-op
    expect(await svc.getSuggestions("438628")).toEqual([]);
    await call(variantChoiceHandler, { iin: "438628", artId: "axis_neo" }, "b");
    await call(variantChoiceHandler, { iin: "438628", artId: "axis_ace" }, "b");
    expect(await svc.getSuggestions("438628")).toEqual([]); // neo=1, ace=1
    await call(variantChoiceHandler, { iin: "438628", artId: "axis_ace" }, "c");
    await call(variantChoiceHandler, { iin: "438628", artId: "axis_ace" }, "d");
    expect(await svc.getSuggestions("438628")).toEqual([{ artId: "axis_ace", count: 3 }]);
  });
});
