/**
 * RewardsConfigService — runtime source of truth for Cikka Mall / Cikka Pay reward logic.
 *
 * - Keeps the live (PUBLISHED) RewardConfig in memory so RewardsCalcService can read it synchronously.
 * - Polls the DB every 30 s so every backend instance picks up a publish/rollback within seconds,
 *   and promotes SCHEDULED versions once their effectiveFrom has passed.
 * - Seeds version 1 from DEFAULT_REWARD_CONFIG (today's hard-coded logic) on first boot.
 * - Every write is recorded in reward_config_audit.
 */
import crypto from "crypto";
import { prisma } from "../config/prisma";
import {
  DEFAULT_REWARD_CONFIG,
  CREDIT_CARD_TABLE_SLABS,
  UTILITY_TABLE_SLABS,
  RewardConfig,
  validateRewardConfig,
} from "../rewards/rewardConfig.schema";
import { calcMallEconomics, calcMallRewards, calcPayRewards, q } from "../rewards/rewardCalc";

export interface AdminActor {
  id: string;
  email?: string;
  role?: string;
  ip?: string;
}

export class RewardsConfigError extends Error {
  constructor(message: string, public status = 400, public details?: string[]) {
    super(message);
  }
}

const POLL_MS = 30_000;

/**
 * Commission, fees, taxes and the points ratio are business/legal terms, not reward logic.
 * The dashboard shows them read-only and the API refuses to change them.
 */
export const LOCKED_PATHS = [
  "global.ciPointsPerRupee",
  "global.productGstPercent",
  "global.servicesGstPercent",
  "mall.buyerPlatformFee",
  "mall.sellerPlatformFeePerItem",
  "mall.successChargePercentOfGsv",
  "mall.shippingPerItemDefault",
  "mall.tdsPercentOfGross",
  "mall.tcsPercentOfNetBase",
  "mall.defaultCommissionPercentOfNetBase",
  "mall.specialCommissionPercentOfNetBase",
  "mall.redemptionMallCommissionPercent",
  // Cikka Mall: only the buyer reward rates (normal / special) are editable for now.
  "mall.enabled",
  "mall.specialSellerCashbackMultiplier",
  "mall.cashbackSlabs",
  "mall.rewardHoldDays",
  "mall.perUserMonthlyCapRupees",
];
const getPath = (o: any, path: string) => path.split(".").reduce((v, k) => (v == null ? v : v[k]), o);
const PUBLISH_ROLES = ["SUPER_ADMIN"];
const EDIT_ROLES = ["SUPER_ADMIN", "REWARDS_MANAGER"];

let live: { config: RewardConfig; version: number; checksum: string; publishedAt: Date | null } = {
  config: DEFAULT_REWARD_CONFIG,
  version: 0,
  checksum: checksumOf(DEFAULT_REWARD_CONFIG),
  publishedAt: null,
};
let pollTimer: NodeJS.Timeout | null = null;

function checksumOf(config: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(config)).digest("hex");
}

/** Flat list of changed JSON paths: [{ path, from, to }]. */
export function diffConfigs(a: unknown, b: unknown, path = ""): { path: string; from: unknown; to: unknown }[] {
  if (JSON.stringify(a) === JSON.stringify(b)) return [];
  const isObj = (v: unknown) => v !== null && typeof v === "object";
  if (!isObj(a) || !isObj(b) || Array.isArray(a) !== Array.isArray(b)) return [{ path: path || "(root)", from: a, to: b }];
  const keys = new Set([...Object.keys(a as object), ...Object.keys(b as object)]);
  return [...keys].flatMap((k) =>
    diffConfigs((a as any)[k], (b as any)[k], path ? `${path}.${k}` : k)
  );
}

function assertRole(actor: AdminActor, roles: string[]) {
  if (!roles.includes(String(actor.role || "").toUpperCase())) {
    throw new RewardsConfigError(`This action requires one of: ${roles.join(", ")}`, 403);
  }
}

async function audit(actor: AdminActor, action: string, summary: string, extra: { versionId?: string; version?: number; diff?: unknown } = {}) {
  await prisma.rewardConfigAudit.create({
    data: {
      adminId: actor.id,
      adminEmail: actor.email ?? null,
      action,
      summary,
      versionId: extra.versionId ?? null,
      version: extra.version ?? null,
      diff: (extra.diff as any) ?? undefined,
      ip: actor.ip ?? null,
    },
  });
}

async function nextVersionNumber(): Promise<number> {
  const top = await prisma.rewardConfigVersion.aggregate({ _max: { version: true } });
  return (top._max.version ?? 0) + 1;
}

export const RewardsConfigService = {
  /** Synchronous accessor used by the calculation layer. */
  current(): RewardConfig {
    return live.config;
  },
  currentMeta() {
    return { version: live.version, checksum: live.checksum, publishedAt: live.publishedAt };
  },

  /** Load live config; seed v1 if the table is empty; start polling. Safe to call more than once. */
  async init(): Promise<void> {
    try {
      const count = await prisma.rewardConfigVersion.count();
      if (count === 0) {
        await prisma.rewardConfigVersion.create({
          data: {
            version: 1,
            status: "PUBLISHED",
            config: DEFAULT_REWARD_CONFIG as any,
            checksum: checksumOf(DEFAULT_REWARD_CONFIG),
            changeNote: "Seeded from previously hard-coded reward logic",
            createdById: "system",
            createdByEmail: "system",
            publishedAt: new Date(),
          },
        });
        await audit({ id: "system", email: "system" }, "SEED", "Seeded version 1 from hard-coded defaults", { version: 1 });
      }
      await upgradeUtilityTable();
      await this.refresh();
    } catch (err: any) {
      console.error("❌ [rewards-config] init failed, using built-in defaults:", err?.message || err);
    }
    if (!pollTimer) {
      pollTimer = setInterval(() => this.refresh().catch(() => {}), POLL_MS);
      pollTimer.unref?.();
    }
  },

  stop() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
  },

  /** Promote due SCHEDULED versions and reload the live config if it changed. */
  async refresh(): Promise<void> {
    const due = await prisma.rewardConfigVersion.findFirst({
      where: { status: "SCHEDULED", effectiveFrom: { lte: new Date() } },
      orderBy: { effectiveFrom: "asc" },
    });
    if (due) await activate(due.id);

    const row = await prisma.rewardConfigVersion.findFirst({
      where: { status: "PUBLISHED" },
      orderBy: { version: "desc" },
    });
    if (!row || (row.checksum === live.checksum && row.version === live.version)) return;
    const v = validateRewardConfig(row.config);
    if (!v.ok) {
      console.error(`❌ [rewards-config] published v${row.version} is invalid, keeping v${live.version}:`, v.errors);
      return;
    }
    live = { config: v.config, version: row.version, checksum: row.checksum, publishedAt: row.publishedAt };
    console.log(`✅ [rewards-config] live config is now v${row.version}`);
  },

  async listVersions() {
    return prisma.rewardConfigVersion.findMany({
      orderBy: { version: "desc" },
      take: 100,
      select: {
        id: true, version: true, status: true, changeNote: true, effectiveFrom: true,
        createdById: true, createdByEmail: true, approvedById: true, publishedAt: true, createdAt: true, updatedAt: true,
      },
    });
  },

  async getVersion(id: string) {
    const row = await prisma.rewardConfigVersion.findUnique({ where: { id } });
    if (!row) throw new RewardsConfigError("Version not found", 404);
    return { ...row, diffFromLive: diffConfigs(live.config, row.config) };
  },

  /** Returns the open draft, or creates one cloned from live (or from `fromVersionId`). */
  async createDraft(actor: AdminActor, fromVersionId?: string) {
    assertRole(actor, EDIT_ROLES);
    const existing = await prisma.rewardConfigVersion.findFirst({ where: { status: "DRAFT" } });
    if (existing) return existing;

    let base: unknown = live.config;
    if (fromVersionId) {
      const src = await prisma.rewardConfigVersion.findUnique({ where: { id: fromVersionId } });
      if (!src) throw new RewardsConfigError("Source version not found", 404);
      base = src.config;
    }
    const version = await nextVersionNumber();
    const row = await prisma.rewardConfigVersion.create({
      data: {
        version,
        status: "DRAFT",
        config: base as any,
        checksum: checksumOf(base),
        createdById: actor.id,
        createdByEmail: actor.email ?? null,
      },
    });
    await audit(actor, "CREATE_DRAFT", `Created draft v${version}`, { versionId: row.id, version });
    return row;
  },

  async updateDraft(actor: AdminActor, id: string, config: unknown, changeNote?: string) {
    assertRole(actor, EDIT_ROLES);
    const row = await prisma.rewardConfigVersion.findUnique({ where: { id } });
    if (!row) throw new RewardsConfigError("Draft not found", 404);
    if (row.status !== "DRAFT") throw new RewardsConfigError("Only drafts can be edited", 409);

    const v = validateRewardConfig(config);
    if (!v.ok) throw new RewardsConfigError("Config is invalid", 422, v.errors);

    const lockedChanges = LOCKED_PATHS.filter((p) => JSON.stringify(getPath(live.config, p)) !== JSON.stringify(getPath(v.config, p)));
    if (lockedChanges.length) {
      throw new RewardsConfigError("These settings are locked and can't be changed from the dashboard", 422, lockedChanges);
    }

    const diff = diffConfigs(row.config, v.config);
    const updated = await prisma.rewardConfigVersion.update({
      where: { id },
      data: { config: v.config as any, checksum: checksumOf(v.config), changeNote: changeNote ?? row.changeNote },
    });
    if (diff.length) {
      await audit(actor, "EDIT_DRAFT", `Edited draft v${row.version} (${diff.length} change${diff.length > 1 ? "s" : ""})`, {
        versionId: id, version: row.version, diff,
      });
    }
    return updated;
  },

  async discardDraft(actor: AdminActor, id: string) {
    assertRole(actor, EDIT_ROLES);
    const row = await prisma.rewardConfigVersion.findUnique({ where: { id } });
    if (!row || row.status !== "DRAFT") throw new RewardsConfigError("Draft not found", 404);
    await prisma.rewardConfigVersion.update({ where: { id }, data: { status: "ARCHIVED" } });
    await audit(actor, "DISCARD", `Discarded draft v${row.version}`, { versionId: id, version: row.version });
  },

  /**
   * Publish a draft now or at `effectiveFrom`.
   * Blocks when any guardrail scenario has negative Cikka margin unless `overrideReason` is given.
   * Set REWARDS_REQUIRE_SECOND_APPROVER=true to forbid authors publishing their own drafts.
   */
  async publish(actor: AdminActor, id: string, opts: { changeNote?: string; effectiveFrom?: string; overrideReason?: string } = {}) {
    assertRole(actor, PUBLISH_ROLES);
    const row = await prisma.rewardConfigVersion.findUnique({ where: { id } });
    if (!row) throw new RewardsConfigError("Version not found", 404);
    if (row.status !== "DRAFT") throw new RewardsConfigError(`Cannot publish a ${row.status} version`, 409);
    if (process.env.REWARDS_REQUIRE_SECOND_APPROVER === "true" && row.createdById === actor.id) {
      throw new RewardsConfigError("A different admin must approve and publish this draft", 403);
    }
    const note = (opts.changeNote ?? row.changeNote).trim();
    if (note.length < 5) throw new RewardsConfigError("A change note (min 5 characters) is required to publish", 422);

    const v = validateRewardConfig(row.config);
    if (!v.ok) throw new RewardsConfigError("Config is invalid", 422, v.errors);

    const guard = guardrailReport(v.config);
    if (guard.losingScenarios.length && !opts.overrideReason?.trim()) {
      throw new RewardsConfigError(
        "Publishing blocked: some scenarios give Cikka a negative margin after rewards. Provide an override reason to publish anyway.",
        422,
        guard.losingScenarios.map((s) => `${s.name}: margin ₹${s.marginAfterPoints}`)
      );
    }

    const effectiveFrom = opts.effectiveFrom ? new Date(opts.effectiveFrom) : null;
    if (effectiveFrom && isNaN(effectiveFrom.getTime())) throw new RewardsConfigError("Invalid effectiveFrom", 422);
    const diff = diffConfigs(live.config, v.config);

    if (effectiveFrom && effectiveFrom > new Date()) {
      await prisma.rewardConfigVersion.update({
        where: { id },
        data: { status: "SCHEDULED", effectiveFrom, changeNote: note, approvedById: actor.id },
      });
      await audit(actor, "SCHEDULE", `Scheduled v${row.version} for ${effectiveFrom.toISOString()} — ${note}`, {
        versionId: id, version: row.version, diff,
      });
    } else {
      await prisma.rewardConfigVersion.update({ where: { id }, data: { changeNote: note, approvedById: actor.id } });
      await activate(id);
      await audit(
        actor,
        "PUBLISH",
        `Published v${row.version} — ${note}${opts.overrideReason ? ` (guardrail override: ${opts.overrideReason})` : ""}`,
        { versionId: id, version: row.version, diff }
      );
    }
    await this.refresh();
    return prisma.rewardConfigVersion.findUnique({ where: { id } });
  },

  /** Re-publish an older version's config as a brand-new version. */
  async rollback(actor: AdminActor, versionId: string, reason: string) {
    assertRole(actor, PUBLISH_ROLES);
    const src = await prisma.rewardConfigVersion.findUnique({ where: { id: versionId } });
    if (!src) throw new RewardsConfigError("Version not found", 404);
    const v = validateRewardConfig(src.config);
    if (!v.ok) throw new RewardsConfigError("That version's config is no longer valid", 422, v.errors);

    const version = await nextVersionNumber();
    const row = await prisma.rewardConfigVersion.create({
      data: {
        version,
        status: "DRAFT",
        config: v.config as any,
        checksum: checksumOf(v.config),
        changeNote: `Rollback to v${src.version}: ${reason}`,
        createdById: actor.id,
        createdByEmail: actor.email ?? null,
        approvedById: actor.id,
      },
    });
    await activate(row.id);
    await audit(actor, "ROLLBACK", `Rolled back to v${src.version} as v${version} — ${reason}`, {
      versionId: row.id, version, diff: diffConfigs(live.config, v.config),
    });
    await this.refresh();
    return row;
  },

  /** Emergency stop/resume for Mall or Pay rewards; publishes immediately as a new version. */
  async setKillSwitch(actor: AdminActor, channel: "mall" | "pay", on: boolean, reason: string) {
    assertRole(actor, PUBLISH_ROLES);
    const next: RewardConfig = JSON.parse(JSON.stringify(live.config));
    next.global.killSwitch[channel] = on;
    const version = await nextVersionNumber();
    const row = await prisma.rewardConfigVersion.create({
      data: {
        version,
        status: "DRAFT",
        config: next as any,
        checksum: checksumOf(next),
        changeNote: `Kill switch ${channel} ${on ? "ON" : "OFF"}: ${reason}`,
        createdById: actor.id,
        createdByEmail: actor.email ?? null,
        approvedById: actor.id,
      },
    });
    await activate(row.id);
    await audit(actor, "KILL_SWITCH", `${channel.toUpperCase()} rewards ${on ? "STOPPED" : "RESUMED"} (v${version}) — ${reason}`, {
      versionId: row.id, version,
    });
    await this.refresh();
    return row;
  },

  async listAudit(limit = 200) {
    return prisma.rewardConfigAudit.findMany({ orderBy: { createdAt: "desc" }, take: Math.min(limit, 1000) });
  },

  /** Guardrails + real-data impact (last `days` days) of a candidate config vs the live one. */
  async simulate(config: unknown, days = 30) {
    const v = validateRewardConfig(config);
    if (!v.ok) throw new RewardsConfigError("Config is invalid", 422, v.errors);
    const since = new Date(Date.now() - days * 86_400_000);

    const [orders, bills] = await Promise.all([
      prisma.order.findMany({
        where: { createdAt: { gte: since }, isReplacement: false },
        select: { totalAmount: true, seller: { select: { isSpecialSeller: true } } },
        take: 50_000,
      }),
      prisma.bbpsTransaction.findMany({
        where: { createdAt: { gte: since }, status: "SUCCESS" as any },
        select: { amountPaid: true, billAmount: true, category: true },
        take: 50_000,
      }),
    ]);

    const sum = (cfg: RewardConfig) => {
      let mallCashback = 0, mallPoints = 0, payCashback = 0, payPoints = 0;
      for (const o of orders) {
        const r = calcMallRewards(cfg, Number(o.totalAmount), Boolean(o.seller?.isSpecialSeller));
        mallCashback += r.cashbackEarned;
        mallPoints += r.ciPointsEarned;
      }
      for (const b of bills) {
        const amt = Number(b.amountPaid ?? b.billAmount ?? 0);
        const cat = /credit/i.test(String(b.category || "")) ? "credit_card" : "utility";
        const r = calcPayRewards(cfg, amt, cat);
        payCashback += r.cashbackEarned;
        payPoints += r.ciPointsEarned;
      }
      const ppr = cfg.global.ciPointsPerRupee;
      return {
        mallCashback: q(mallCashback),
        mallPoints,
        payCashback: q(payCashback),
        payPoints,
        totalCostRupees: q(mallCashback + payCashback + (mallPoints + payPoints) / ppr),
      };
    };

    const current = sum(live.config);
    const candidate = sum(v.config);
    return {
      days,
      sample: { orders: orders.length, billPayments: bills.length },
      current,
      candidate,
      deltaCostRupees: q(candidate.totalCostRupees - current.totalCostRupees),
      guardrails: guardrailReport(v.config),
      diffFromLive: diffConfigs(live.config, v.config),
    };
  },
};

/** Flip `id` to PUBLISHED and archive the previously published version (single transaction). */
/**
 * One-time upgrade: older published configs pointed utility bills at the credit card table.
 * If the published config still does, publish a new version with the official utility table (Table B).
 */
async function upgradeUtilityTable(): Promise<void> {
  const row = await prisma.rewardConfigVersion.findFirst({ where: { status: "PUBLISHED" }, orderBy: { version: "desc" } });
  if (!row) return;
  const cfg = row.config as any;
  if (JSON.stringify(cfg?.pay?.utility?.slabs) !== JSON.stringify(CREDIT_CARD_TABLE_SLABS)) return;

  const next = {
    ...cfg,
    pay: { ...cfg.pay, utility: { ...cfg.pay.utility, slabs: UTILITY_TABLE_SLABS, slabMode: "scale" } },
  };
  const v = validateRewardConfig(next);
  if (!v.ok) {
    console.error("[rewards-config] utility table upgrade is invalid, not applied:", v.errors);
    return;
  }
  const max = await prisma.rewardConfigVersion.findFirst({ orderBy: { version: "desc" }, select: { version: true } });
  const version = (max?.version ?? row.version) + 1;
  const created = await prisma.rewardConfigVersion.create({
    data: {
      version,
      status: "DRAFT",
      config: v.config as any,
      checksum: checksumOf(v.config),
      changeNote: "Utility bills use the official utility table (Table B) instead of the credit card table",
      createdById: "system",
      createdByEmail: "system",
    },
  });
  await activate(created.id);
  await audit({ id: "system", email: "system" }, "PUBLISH", "Published official utility reward table (Table B)", { versionId: created.id, version });
  console.log("[rewards-config] published v" + version + ": utility table (Table B)");
}

async function activate(id: string) {
  await prisma.$transaction([
    prisma.rewardConfigVersion.updateMany({
      where: { status: "PUBLISHED", NOT: { id } },
      data: { status: "ARCHIVED" },
    }),
    prisma.rewardConfigVersion.update({
      where: { id },
      data: { status: "PUBLISHED", publishedAt: new Date() },
    }),
  ]);
}

/** Margin check across representative orders (the HTML quick scenarios + each slab boundary). */
export function guardrailReport(cfg: RewardConfig) {
  const scenarios: { name: string; gsv: number; qty: number; special: boolean }[] = [
    { name: "Normal ₹4,000", gsv: 4000, qty: 1, special: false },
    { name: "Special ₹6,000", gsv: 6000, qty: 1, special: true },
    { name: "2 items ₹1,500 each", gsv: 1500, qty: 2, special: false },
    { name: "Luxury ₹10,000", gsv: 10000, qty: 1, special: false },
    ...cfg.mall.cashbackSlabs.flatMap((s) => {
      const amt = Math.max(1, s.max ?? s.min * 2);
      return [
        { name: `Slab ${s.label ?? s.min} (normal)`, gsv: amt, qty: 1, special: false },
        { name: `Slab ${s.label ?? s.min} (special)`, gsv: amt, qty: 1, special: true },
      ];
    }),
  ];
  const results = scenarios.map((s) => {
    const e = calcMallEconomics(cfg, { gsvPerUnit: s.gsv, quantity: s.qty, isSpecialSeller: s.special });
    const cashback = calcMallRewards(cfg, e.totalGsv, s.special).cashbackEarned;
    return {
      name: s.name,
      gsv: e.totalGsv,
      sellerPayout: e.netSellerPayout,
      retained: e.cikka.retained,
      rewardRupees: e.rewards.rewardRupees,
      cashback,
      marginAfterPoints: q(e.cikka.marginAfterPoints - cashback),
    };
  });
  return {
    scenarios: results,
    /** Blocks publishing (unless overridden). */
    losingScenarios: results.filter((r) => r.marginAfterPoints < 0),
    /** Warning only: fixed seller fees exceed the item value. */
    negativeSellerPayout: results.filter((r) => r.sellerPayout < 0),
  };
}
