/**
 * Founder Note dashboard API — /api/admin/rewards/*  (admin JWT required, mounted after requireAdminAuth)
 * plus public app endpoints /api/rewards/config and /api/rewards/quote.
 */
import type { Request, Response } from "express";
import { prisma } from "../config/prisma";
import {
  AdminActor,
  RewardsConfigError,
  RewardsConfigService,
  guardrailReport,
} from "../services/rewardsConfig.service";
import { publicRewardConfig } from "../rewards/rewardConfig.schema";
import { calcMallEconomics, calcMallRewards, calcPayRewards, q } from "../rewards/rewardCalc";

function actorOf(req: Request): AdminActor {
  const a = (req as any).admin || {};
  return { id: String(a.id || "unknown"), email: a.email, role: a.role, ip: req.ip };
}

function handle(fn: (req: Request, res: Response) => Promise<unknown>) {
  return async (req: Request, res: Response) => {
    try {
      const data = await fn(req, res);
      if (!res.headersSent) res.json({ success: true, ...(data as object) });
    } catch (err: any) {
      if (err instanceof RewardsConfigError) {
        res.status(err.status).json({ success: false, error: err.message, details: err.details });
        return;
      }
      console.error("[admin-rewards]", err);
      res.status(500).json({ success: false, error: "Internal error" });
    }
  };
}

// ─── Config lifecycle ─────────────────────────────────────────────────────────

export const getLive = handle(async () => ({
  ...RewardsConfigService.currentMeta(),
  config: RewardsConfigService.current(),
  guardrails: guardrailReport(RewardsConfigService.current()),
}));

export const listVersions = handle(async () => ({ versions: await RewardsConfigService.listVersions() }));

export const getVersion = handle(async (req) => ({ version: await RewardsConfigService.getVersion(req.params.id) }));

export const createDraft = handle(async (req) => ({
  draft: await RewardsConfigService.createDraft(actorOf(req), req.body?.fromVersionId),
}));

export const updateDraft = handle(async (req) => ({
  draft: await RewardsConfigService.updateDraft(actorOf(req), req.params.id, req.body?.config, req.body?.changeNote),
}));

export const discardDraft = handle(async (req) => {
  await RewardsConfigService.discardDraft(actorOf(req), req.params.id);
  return {};
});

export const publishVersion = handle(async (req) => ({
  version: await RewardsConfigService.publish(actorOf(req), req.params.id, {
    changeNote: req.body?.changeNote,
    effectiveFrom: req.body?.effectiveFrom,
    overrideReason: req.body?.overrideReason,
  }),
}));

export const rollbackVersion = handle(async (req) => {
  const reason = String(req.body?.reason || "").trim();
  if (reason.length < 5) throw new RewardsConfigError("A rollback reason (min 5 characters) is required", 422);
  return { version: await RewardsConfigService.rollback(actorOf(req), req.params.id, reason) };
});

export const setKillSwitch = handle(async (req) => {
  const channel = req.body?.channel;
  const reason = String(req.body?.reason || "").trim();
  if (channel !== "mall" && channel !== "pay") throw new RewardsConfigError("channel must be 'mall' or 'pay'", 422);
  if (reason.length < 5) throw new RewardsConfigError("A reason (min 5 characters) is required", 422);
  return { version: await RewardsConfigService.setKillSwitch(actorOf(req), channel, Boolean(req.body?.on), reason) };
});

export const simulate = handle(async (req) => ({
  report: await RewardsConfigService.simulate(req.body?.config, Math.min(180, Math.max(1, Number(req.body?.days) || 30))),
}));

/** Stateless calculator for the dashboard's live payout card (works on a draft config). */
export const calculate = handle(async (req) => {
  const cfg = req.body?.config ?? RewardsConfigService.current();
  const { validateRewardConfig } = await import("../rewards/rewardConfig.schema");
  const v = validateRewardConfig(cfg);
  if (!v.ok) throw new RewardsConfigError("Config is invalid", 422, v.errors);
  const i = req.body?.input || {};
  if (req.body?.channel === "pay") {
    return { result: calcPayRewards(v.config, Number(i.amount) || 0, i.category === "utility" ? "utility" : "credit_card") };
  }
  const economics = calcMallEconomics(v.config, {
    gsvPerUnit: Number(i.gsvPerUnit) || 0,
    quantity: Number(i.quantity) || 1,
    commissionPercentOfNetBase: i.commissionPercent != null ? Number(i.commissionPercent) : undefined,
    rewardRatePercent: i.rewardRatePercent != null ? Number(i.rewardRatePercent) : undefined,
    shippingPerItem: i.shippingPerItem != null ? Number(i.shippingPerItem) : undefined,
    isSpecialSeller: Boolean(i.isSpecialSeller),
  });
  const rewards = calcMallRewards(v.config, economics.totalGsv, Boolean(i.isSpecialSeller), i.rewardRatePercent);
  return { result: { economics, rewards } };
});

export const listAudit = handle(async (req) => ({
  entries: await RewardsConfigService.listAudit(Number(req.query.limit) || 200),
}));

// ─── Special sellers ──────────────────────────────────────────────────────────

export const listSellers = handle(async (req) => {
  const search = String(req.query.search || "").trim();
  const sellers = await prisma.seller.findMany({
    where: search
      ? { OR: [{ businessName: { contains: search, mode: "insensitive" } } as any, { email: { contains: search, mode: "insensitive" } } as any] }
      : undefined,
    select: { id: true, businessName: true, email: true, isSpecialSeller: true } as any,
    orderBy: { createdAt: "desc" } as any,
    take: 200,
  });
  return { sellers };
});

export const setSpecialSeller = handle(async (req, _res) => {
  const actor = actorOf(req);
  if (String(actor.role).toUpperCase() !== "SUPER_ADMIN") throw new RewardsConfigError("SUPER_ADMIN only", 403);
  const isSpecial = Boolean(req.body?.isSpecialSeller);
  const seller = await prisma.seller.update({
    where: { id: req.params.id },
    data: { isSpecialSeller: isSpecial },
    select: { id: true, isSpecialSeller: true } as any,
  });
  await prisma.rewardConfigAudit.create({
    data: {
      adminId: actor.id,
      adminEmail: actor.email ?? null,
      action: "SPECIAL_SELLER",
      summary: `Seller ${req.params.id} special = ${isSpecial}`,
      ip: actor.ip ?? null,
    },
  });
  return { seller };
});

// ─── Analytics ────────────────────────────────────────────────────────────────

export const analytics = handle(async (req) => {
  const range = String(req.query.range || "month");
  const days = range === "day" ? 1 : range === "week" ? 7 : range === "year" ? 365 : 30;
  const since = new Date(Date.now() - days * 86_400_000);
  const prevSince = new Date(since.getTime() - days * 86_400_000);

  const window = async (from: Date, to: Date) => {
    const rows = await prisma.loyaltyLedger.findMany({
      where: { createdAt: { gte: from, lt: to }, txType: { in: ["EARN_ORDER", "EARN_CASHBACK", "EARN_BBPS"] as any } },
      select: { txType: true, pointsDelta: true, cashPaiseDelta: true, orderId: true, createdAt: true },
    });
    let mallCash = 0, payCash = 0, mallPts = 0, payPts = 0;
    for (const r of rows) {
      const isPay = r.txType === ("EARN_BBPS" as any) || (!r.orderId && r.txType === ("EARN_CASHBACK" as any));
      if (isPay) { payCash += r.cashPaiseDelta / 100; payPts += r.pointsDelta; }
      else { mallCash += r.cashPaiseDelta / 100; mallPts += r.pointsDelta; }
    }
    return { rows, mallCash, payCash, mallPts, payPts };
  };

  const now = new Date();
  const [cur, prev] = await Promise.all([window(since, now), window(prevSince, since)]);
  const ppr = RewardsConfigService.current().global.ciPointsPerRupee;
  const total = (w: typeof cur) => w.mallCash + w.payCash + (w.mallPts + w.payPts) / ppr;
  const change = (a: number, b: number) => (b === 0 ? (a > 0 ? 100 : 0) : q(((a - b) / b) * 100));

  const budget = RewardsConfigService.current().budget.monthlyRewardBudgetRupees;
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const mtd = await window(monthStart, now);

  // 12 monthly buckets for the chart
  const series: { label: string; value: number; highlight?: boolean }[] = [];
  const yearRows = await window(new Date(now.getFullYear(), now.getMonth() - 11, 1), now);
  for (let i = 11; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const e = new Date(d.getFullYear(), d.getMonth() + 1, 1);
    const v = yearRows.rows
      .filter((r) => r.createdAt >= d && r.createdAt < e)
      .reduce((s, r) => s + r.cashPaiseDelta / 100 + r.pointsDelta / ppr, 0);
    series.push({ label: d.toLocaleString("en-IN", { month: "short" }), value: q(v), highlight: i === 0 });
  }

  return {
    analytics: {
      totalRewardsRupees: q(total(cur)),
      totalRewardsChange: change(total(cur), total(prev)),
      mallCashbackRupees: q(cur.mallCash),
      mallCashbackChange: change(cur.mallCash, prev.mallCash),
      payCashbackRupees: q(cur.payCash),
      payCashbackChange: change(cur.payCash, prev.payCash),
      ciPointsIssued: cur.mallPts + cur.payPts,
      ciPointsChange: change(cur.mallPts + cur.payPts, prev.mallPts + prev.payPts),
      budgetUtilizationPercent: budget ? q((total(mtd) / budget) * 100) : 0,
      monthlySeries: series,
    },
  };
});

// ─── Public (Cikka app) ───────────────────────────────────────────────────────

/** GET /api/rewards/config — public subset with ETag so the app can cache it. */
export async function getPublicConfig(req: Request, res: Response) {
  const meta = RewardsConfigService.currentMeta();
  const etag = `"rc-${meta.version}-${meta.checksum.slice(0, 16)}"`;
  res.setHeader("ETag", etag);
  res.setHeader("Cache-Control", "no-cache"); // always revalidate so dashboard changes show up at once
  if (req.headers["if-none-match"] === etag) {
    res.status(304).end();
    return;
  }
  res.json({ success: true, version: meta.version, config: publicRewardConfig(RewardsConfigService.current()) });
}

/** POST /api/rewards/quote — authoritative reward preview. Body: { channel: "mall"|"pay", amount, isSpecialSeller?, category? } */
export async function quoteRewards(req: Request, res: Response) {
  const cfg = RewardsConfigService.current();
  const amount = Number(req.body?.amount) || 0;
  if (amount <= 0 || amount > 10_000_000) {
    res.status(422).json({ success: false, error: "amount must be between 0 and 1,00,00,000" });
    return;
  }
  const version = RewardsConfigService.currentMeta().version;
  if (req.body?.channel === "pay") {
    const r = calcPayRewards(cfg, amount, req.body?.category === "utility" ? "utility" : "credit_card");
    res.json({ success: true, version, quote: r });
    return;
  }
  const r = calcMallRewards(cfg, amount, Boolean(req.body?.isSpecialSeller));
  res.json({ success: true, version, quote: r });
}

