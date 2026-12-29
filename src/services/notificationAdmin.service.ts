import { prisma } from "../config/prisma";
import { Prisma } from "../generated/prisma/client";
import { PREFS_SENTINEL_CATEGORY } from "../utils/userNotifications";
import { notify } from "./notificationEngine.service";
import { getNotificationSettings } from "./notificationSettings.service";
import { getOverrides, resolveTemplate, TEMPLATE_CATALOG } from "./notificationTemplates.service";

const DAY_MS = 24 * 3600_000;
const IST_OFFSET_MS = 5.5 * 3600_000;

/** Start of the current IST day as a UTC Date. */
export function startOfIstDay(now: Date = new Date()): Date {
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  ist.setUTCHours(0, 0, 0, 0);
  return new Date(ist.getTime() - IST_OFFSET_MS);
}

const pct = (n: number, d: number) => (d > 0 ? Math.round((n / d) * 1000) / 10 : 0);
const change = (cur: number, prev: number): number | null => (prev > 0 ? Math.round(((cur - prev) / prev) * 1000) / 10 : null);

/* ─────────────────────────── audience / segments ─────────────────────────── */

export interface Segment {
  id: string;
  name: string;
  shortName: string;
  tag: string;
  /** % of all active mall shoppers (anyone who browsed, wishlisted or bought in 30d) interested in this category. */
  percent: number;
  /** % of this audience that can receive a phone push (has an active push token). */
  reachPercent: number;
  /** % of interested users who bought in this category (last 30d). */
  buyerPercent: number;
  /** % of interested users who browsed / wishlisted but did NOT buy (last 30d). */
  browsedOnlyPercent: number;
  growth: number;
  status: "Active" | "Paused";
  avgCtr: number;
  sampleAdTitle: string;
  sampleAdBody: string;
}

export function slugify(s: string): string {
  return s.toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function tagFor(name: string): string {
  const letters = name.replace(/[^A-Za-z]/g, "").toUpperCase();
  return (letters.slice(0, 3) || "CAT").padEnd(3, "X");
}

function shortName(name: string): string {
  return name.split(/\s*(?:&|and|\/|,)\s*/i)[0].trim() || name;
}

const CATEGORY_ALIASES: Record<string, string> = {
  cosmetic: "Beauty", cosmetics: "Beauty", beauty: "Beauty", skincare: "Beauty", makeup: "Beauty",
  shoes: "Shoes", shoe: "Shoes", shoeswear: "Shoes", footwear: "Shoes", sneakers: "Shoes",
  perfume: "Perfumes", perfumes: "Perfumes", fragrance: "Perfumes", fragrances: "Perfumes",
  bag: "Bags", bags: "Bags", fashion: "Fashion", apparel: "Fashion", clothing: "Fashion",
  electronics: "Electronics", electronic: "Electronics", watch: "Watches", watches: "Watches",
  lifestyle: "Lifestyle",
};

/** Normalises app/DB category labels so "Cosmetic", "Cosmetics" and "Beauty" count as one category. Uncategorised => null. */
export function canonicalCategory(raw: unknown): string | null {
  const t = String(raw ?? "").trim();
  if (!t) return null;
  const key = t.toLowerCase();
  if (["all", "general", "curated", "wishlist", "other", "null", "undefined"].includes(key)) return null;
  if (CATEGORY_ALIASES[key]) return CATEGORY_ALIASES[key];
  return t.slice(0, 40).replace(/\b\w/g, (c) => c.toUpperCase());
}

const INTEREST_WINDOW_DAYS = 30;

interface SignalRow { userId: string; cat: string; kind: "view" | "buy"; at: Date }

/** Every browse/wishlist/purchase signal in the last 60 days (30d current + 30d previous for growth). */
async function interestSignals(): Promise<SignalRow[]> {
  const since = new Date(Date.now() - 2 * INTEREST_WINDOW_DAYS * DAY_MS);
  const [events, buys] = await Promise.all([
    prisma.$queryRaw<{ userId: string; cat: string; at: Date }[]>(Prisma.sql`
      SELECT e."userId" AS "userId", e."category" AS cat, e."createdAt" AS at
      FROM "product_interest_events" e WHERE e."createdAt" >= ${since}`),
    prisma.$queryRaw<{ userId: string; cat: string; at: Date }[]>(Prisma.sql`
      SELECT o."userId" AS "userId", p."category" AS cat, o."createdAt" AS at
      FROM "order_items" oi
      JOIN "orders" o ON o."id" = oi."orderId"
      JOIN "products" p ON p."id" = oi."productId"
      WHERE o."userId" IS NOT NULL AND o."status" <> 'CANCELLED' AND o."createdAt" >= ${since}
        AND p."category" IS NOT NULL`),
  ]);
  const out: SignalRow[] = [];
  for (const r of events) { const c = canonicalCategory(r.cat); if (c) out.push({ userId: r.userId, cat: c, kind: "view", at: r.at }); }
  for (const r of buys) { const c = canonicalCategory(r.cat); if (c) out.push({ userId: r.userId, cat: c, kind: "buy", at: r.at }); }
  return out;
}

interface CatAudience { cat: string; interested: Set<string>; buyers: Set<string>; browsedOnly: Set<string>; prevInterested: number }

/** Categories the Mall shows right now: at least one ACTIVE product from a seller who is not suspended. */
async function liveMallCategories(): Promise<Set<string>> {
  const rows = await prisma.product.findMany({
    where: { status: "ACTIVE", seller: { isSuspended: false }, category: { not: null } },
    select: { category: true },
    distinct: ["category"],
  });
  return new Set(rows.map((r) => canonicalCategory(r.category)).filter((c): c is string => c !== null));
}

async function categoryAudiences(): Promise<{ engaged: Set<string>; cats: CatAudience[] }> {
  const [allSignals, live] = await Promise.all([interestSignals(), liveMallCategories()]);
  // Old views / purchases of categories the Mall no longer sells don't create segments or count as active shoppers.
  const signals = allSignals.filter((s) => live.has(s.cat));
  const cut = Date.now() - INTEREST_WINDOW_DAYS * DAY_MS;
  const byCat = new Map<string, { cur: SignalRow[]; prev: Set<string> }>();
  const engaged = new Set<string>();
  for (const s of signals) {
    const e = byCat.get(s.cat) ?? { cur: [], prev: new Set<string>() };
    if (new Date(s.at).getTime() >= cut) { e.cur.push(s); engaged.add(s.userId); } else e.prev.add(s.userId);
    byCat.set(s.cat, e);
  }
  const cats: CatAudience[] = [];
  for (const [cat, e] of byCat) {
    if (e.cur.length === 0) continue;
    const interested = new Set(e.cur.map((s) => s.userId));
    const buyers = new Set(e.cur.filter((s) => s.kind === "buy").map((s) => s.userId));
    const browsedOnly = new Set([...interested].filter((u) => !buyers.has(u)));
    cats.push({ cat, interested, buyers, browsedOnly, prevInterested: e.prev.size });
  }
  cats.sort((x, y) => y.interested.size - x.interested.size);
  return { engaged, cats };
}

/**
 * Category interest. A user is "interested" in a category if, in the last 30 days, they viewed a product,
 * opened the category, wishlisted an item, or bought in it. All figures are percentages.
 */
export async function getSegments(): Promise<{ totalEngaged: number; segments: Segment[] }> {
  const { engaged, cats } = await categoryAudiences();
  const pushRows = await prisma.userPushToken.groupBy({ by: ["userId"], where: { isActive: true } });
  const hasPush = new Set(pushRows.map((r) => r.userId));

  const ctrRows = await prisma.$queryRaw<{ seg: string; total: number; reads: number }[]>(Prisma.sql`
    SELECT n."metadata"->>'segmentId' AS seg, COUNT(*)::int AS total, COUNT(*) FILTER (WHERE n."read")::int AS reads
    FROM "UserNotification" n WHERE n."metadata"->>'campaignId' IS NOT NULL GROUP BY 1`);
  const ctrBySeg = new Map(ctrRows.map((r) => [r.seg.split(":")[0], pct(r.reads, r.total)]));

  const segments: Segment[] = cats.map((c) => {
    const id = slugify(c.cat);
    const n = c.interested.size;
    return {
      id,
      name: c.cat,
      shortName: shortName(c.cat),
      tag: tagFor(c.cat),
      percent: pct(n, engaged.size),
      reachPercent: pct([...c.interested].filter((u) => hasPush.has(u)).length, n),
      buyerPercent: pct(c.buyers.size, n),
      browsedOnlyPercent: pct(c.browsedOnly.size, n),
      growth: c.prevInterested > 0 ? Math.round(((n - c.prevInterested) / c.prevInterested) * 1000) / 10 : 100,
      status: "Active" as const,
      avgCtr: ctrBySeg.get(id) ?? 0,
      sampleAdTitle: `New in ${c.cat}`,
      sampleAdBody: `Fresh ${c.cat} picks on Cikka Mall — earn CI Points on every order.`,
    };
  });
  return { totalEngaged: engaged.size, segments };
}

async function resolveSegmentUserIds(segmentId: string): Promise<{ name: string; userIds: string[] }> {
  if (segmentId === "all") {
    const users = await prisma.user.findMany({ select: { id: true } });
    return { name: "All users", userIds: users.map((u) => u.id) };
  }
  if (segmentId.startsWith("bills:")) {
    const b = BILL_BUCKETS.find((x) => x.id === segmentId);
    if (!b) throw new AdminError(404, "Segment not found");
    const rows = await unpaidBillUsers();
    return { name: b.label, userIds: rows.filter((r) => r.days >= b.min && r.days <= b.max).map((r) => r.userId) };
  }
  const [slug, mode] = segmentId.split(":");
  const { cats } = await categoryAudiences();
  const cat = cats.find((c) => slugify(c.cat) === slug);
  if (!cat) throw new AdminError(404, "Segment not found");
  if (mode && mode !== "browsed" && mode !== "buyers") throw new AdminError(404, "Segment not found");
  const set = mode === "browsed" ? cat.browsedOnly : mode === "buyers" ? cat.buyers : cat.interested;
  const label = mode === "browsed" ? `${cat.cat} · browsed, not bought` : mode === "buyers" ? `${cat.cat} · bought` : cat.cat;
  return { name: label, userIds: [...set] };
}

/* ─────────────────────────── unpaid bills ─────────────────────────── */

/** Same rule as the app and the bill reminders: payments reduce billAmount, so anything left (part payment too) is unpaid. */
const UNPAID_SQL = Prisma.sql`(c."billAmount" > 0)`;
const BILL_WINDOW_DAYS = 30;
export const BILL_BUCKETS = [
  { id: "bills:unpaid", label: "Unpaid bills · all", min: -99999, max: 99999 },
  { id: "bills:overdue", label: "Overdue (due date passed)", min: -99999, max: -1 },
  { id: "bills:due-0-3", label: "Due in 0–3 days", min: 0, max: 3 },
  { id: "bills:due-4-7", label: "Due in 4–7 days", min: 4, max: 7 },
  { id: "bills:due-8plus", label: "Due in 8+ days", min: 8, max: 99999 },
];

/**
 * One row per user with a tracked credit-card bill (CardBillCache, due within the last 30 / next 45 days):
 * `unpaid` = something outstanding; `days` = days until (negative = past) the earliest unpaid due date.
 * CEIL matches the app's "days left", so a bill due today is not shown as overdue.
 */
const TRACKED_BILLS_SQL = Prisma.sql`
  SELECT c."userId" AS "userId",
         MIN(CEIL(EXTRACT(EPOCH FROM (c."dueDate" - now())) / 86400)) FILTER (WHERE ${UNPAID_SQL})::int AS days,
         bool_or(${UNPAID_SQL}) AS unpaid
  FROM "card_bill_cache" c
  WHERE c."dueDate" IS NOT NULL
    AND c."dueDate" >= now() - (${BILL_WINDOW_DAYS} * interval '1 day')
    AND c."dueDate" <= now() + interval '45 days'
  GROUP BY c."userId"
`;

/** Recipients of a bulk bill reminder. Only used when sending; the dashboard never receives these ids. */
async function unpaidBillUsers(): Promise<{ userId: string; days: number }[]> {
  return prisma.$queryRaw<{ userId: string; days: number }[]>(
    Prisma.sql`SELECT t."userId", t.days FROM (${TRACKED_BILLS_SQL}) t WHERE t.unpaid`);
}

/** Totals only: the database does the counting and returns a single row, however many users there are. */
export async function getBillsOverview() {
  const bucketCounts = BILL_BUCKETS.map((b, i) => {
    const inBucket = Prisma.sql`t.unpaid AND t.days BETWEEN ${b.min} AND ${b.max}`;
    return Prisma.sql`
      COUNT(*) FILTER (WHERE ${inBucket})::int AS ${Prisma.raw(`n${i}`)},
      COUNT(*) FILTER (WHERE ${inBucket} AND t.push)::int AS ${Prisma.raw(`p${i}`)}`;
  });
  const [rows, totalUsers] = await Promise.all([
    prisma.$queryRaw<Record<string, number>[]>(Prisma.sql`
      SELECT COUNT(*)::int AS tracked,
             COUNT(*) FILTER (WHERE t.unpaid)::int AS unpaid,
             COUNT(*) FILTER (WHERE t.unpaid AND t.push)::int AS "unpaidPush",
             ${Prisma.join(bucketCounts)}
      FROM (
        SELECT b.*, EXISTS (SELECT 1 FROM "UserPushToken" k WHERE k."userId" = b."userId" AND k."isActive") AS push
        FROM (${TRACKED_BILLS_SQL}) b
      ) t`),
    prisma.user.count(),
  ]);
  const n = rows[0];
  return {
    windowDays: BILL_WINDOW_DAYS,
    // % of ALL users who have a bill being tracked (were sent a due reminder in the window)
    trackedPercentOfUsers: pct(n.tracked, totalUsers),
    // Of users with a tracked bill:
    paidPercent: pct(n.tracked - n.unpaid, n.tracked),
    unpaidPercent: pct(n.unpaid, n.tracked),
    unpaidReachPercent: pct(n.unpaidPush, n.unpaid),
    buckets: BILL_BUCKETS.map((b, i) => ({
      id: b.id,
      label: b.label,
      percent: pct(n[`n${i}`], n.tracked),
      reachPercent: pct(n[`p${i}`], n[`n${i}`]),
      hasAudience: n[`n${i}`] > 0,
    })),
    sampleTitle: "Your card bill is due soon",
    sampleBody: "Pay on time with Cikka Pay and earn CI Points + cashback on every bill.",
  };
}

/* ─────────────────────────── campaigns ─────────────────────────── */

export class AdminError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

type CampaignRow = Awaited<ReturnType<typeof prisma.notificationCampaign.findFirstOrThrow>>;

export interface CampaignDto {
  id: string;
  code: string;
  segmentId: string;
  segmentName: string;
  title: string;
  body: string;
  screen: string | null;
  status: string;
  imageUrl: string | null;
  /** % of the chosen audience that was targeted (random sample). */
  reachPercent: number;
  /** % of ALL users this campaign targets. */
  targetPercent: number;
  /** % of targeted users it was delivered to. */
  deliveredPercent: number | null;
  /** % of delivered notifications that were opened. */
  openRate: number | null;
  /** Failure reason, when status is Failed. */
  error: string | null;
  scheduledFor: string | null;
  sentAt: string | null;
  createdAt: string;
  createdBy: string | null;
}

async function readCounts(ids: string[]): Promise<Map<string, number>> {
  if (ids.length === 0) return new Map();
  const rows = await prisma.$queryRaw<{ cid: string; reads: number }[]>(Prisma.sql`
    SELECT n."metadata"->>'campaignId' AS cid, COUNT(*) FILTER (WHERE n."read")::int AS reads
    FROM "UserNotification" n
    WHERE n."metadata"->>'campaignId' IN (${Prisma.join(ids)})
    GROUP BY 1
  `);
  return new Map(rows.map((r) => [r.cid, r.reads]));
}

function toDto(c: CampaignRow, reads: number): CampaignDto {
  const sent = c.status === "Sent" || c.status === "Sending";
  return {
    id: c.id,
    code: `NTF_${String(c.seq).padStart(6, "0")}`,
    segmentId: c.segmentId,
    segmentName: c.segmentName,
    title: c.title,
    body: c.body,
    screen: c.screen,
    status: c.status,
    imageUrl: c.imageUrl,
    reachPercent: c.reachPercent,
    targetPercent: c.targetPercent,
    deliveredPercent: (sent || c.status === "Failed") && c.targetUsers > 0 ? Math.min(100, pct(c.deliveredCount, c.targetUsers)) : null,
    openRate: sent && c.deliveredCount > 0 ? pct(reads, c.deliveredCount) : null,
    error: c.status === "Failed" ? c.error ?? null : null,
    scheduledFor: c.scheduledFor?.toISOString() ?? null,
    sentAt: c.sentAt?.toISOString() ?? null,
    createdAt: c.createdAt.toISOString(),
    createdBy: c.createdBy,
  };
}

export async function listCampaigns(opts: { status?: string; q?: string; limit?: number; kind?: string }): Promise<CampaignDto[]> {
  const where: Prisma.NotificationCampaignWhereInput = {};
  if (opts.kind === "bills") where.segmentId = { startsWith: "bills:" };
  else if (opts.kind === "ads") where.NOT = { segmentId: { startsWith: "bills:" } };
  if (opts.status && opts.status !== "All") where.status = opts.status;
  const q = opts.q?.trim();
  if (q) {
    const seqMatch = /^(?:ntf_)?0*(\d+)$/i.exec(q);
    where.OR = [
      { title: { contains: q, mode: "insensitive" } },
      { segmentName: { contains: q, mode: "insensitive" } },
      ...(seqMatch ? [{ seq: Number(seqMatch[1]) }] : []),
    ];
  }
  const rows = await prisma.notificationCampaign.findMany({
    where,
    orderBy: { createdAt: "desc" },
    take: Math.min(Math.max(opts.limit ?? 50, 1), 200),
  });
  const reads = await readCounts(rows.map((r) => r.id));
  return rows.map((r) => toDto(r, reads.get(r.id) ?? 0));
}

const MAX_TITLE = 65;
const MAX_BODY = 240;
const ALLOWED_SCREENS = new Set([
  "mall", "rewards", "home",
  "wallet", "complete-profile", "orders", "my-coupons", "payment-history", "mall-product",
  "reward-product", "security-settings", "profile", "notifications", "pay",
]);

export async function createCampaign(
  input: { segmentId?: string; title?: string; body?: string; screen?: string | null; scheduledFor?: string | null; imageUrl?: string | null; reachPercent?: number },
  adminLabel: string,
): Promise<CampaignDto> {
  const title = String(input.title ?? "").trim();
  const body = String(input.body ?? "").trim();
  const segmentId = String(input.segmentId ?? "").trim();
  if (!segmentId) throw new AdminError(400, "Choose an audience segment");
  if (!title || !body) throw new AdminError(400, "Title and message are required");
  if (title.length > MAX_TITLE) throw new AdminError(400, `Title must be at most ${MAX_TITLE} characters`);
  if (body.length > MAX_BODY) throw new AdminError(400, `Message must be at most ${MAX_BODY} characters`);
  const screen = input.screen ? String(input.screen) : null;
  if (screen && !ALLOWED_SCREENS.has(screen)) throw new AdminError(400, "Unknown app screen");

  const imageUrl = input.imageUrl ? String(input.imageUrl).trim() : null;
  if (imageUrl && !/^https:\/\/[^\s]+$/i.test(imageUrl)) throw new AdminError(400, "Image must be a public https:// URL");
  const reachPercent = input.reachPercent === undefined ? 100 : Math.round(Number(input.reachPercent));
  if (!Number.isFinite(reachPercent) || reachPercent < 1 || reachPercent > 100) throw new AdminError(400, "Reach must be between 1% and 100%");

  let scheduledFor: Date | null = null;
  if (input.scheduledFor) {
    scheduledFor = new Date(input.scheduledFor);
    if (Number.isNaN(scheduledFor.getTime())) throw new AdminError(400, "Invalid schedule time");
    if (scheduledFor.getTime() > Date.now() + 90 * DAY_MS) throw new AdminError(400, "Schedule must be within 90 days");
    if (scheduledFor.getTime() <= Date.now() + 30_000) scheduledFor = null; // treat near-now as "send now"
  }

  const settings = await getNotificationSettings();
  if (!settings.categories.deals) throw new AdminError(409, "Deals notifications are turned off in Settings");
  const tpl = await resolveTemplate("PROMO_CAMPAIGN", { campaignTitle: title, campaignBody: body });
  if (tpl.disabled) throw new AdminError(409, "The Campaign template is disabled in Templates");

  const { name, userIds } = await resolveSegmentUserIds(segmentId);
  if (userIds.length === 0) throw new AdminError(400, "This audience is empty right now");
  const totalUsers = await prisma.user.count();
  const targeted = Math.max(1, Math.ceil((userIds.length * reachPercent) / 100));

  const row = await prisma.notificationCampaign.create({
    data: {
      segmentId,
      segmentName: name,
      title,
      body,
      screen,
      imageUrl,
      reachPercent,
      status: scheduledFor ? "Scheduled" : "Sending",
      targetUsers: targeted,
      targetPercent: pct(targeted, totalUsers),
      scheduledFor,
      createdBy: adminLabel,
    },
  });

  if (!scheduledFor) {
    // Respond immediately; delivery continues in the background.
    void deliverCampaign(row.id).catch((e) => console.error("[NotificationCampaign] delivery crashed:", e));
  }
  return toDto(row, 0);
}

export async function cancelCampaign(id: string): Promise<CampaignDto> {
  const res = await prisma.notificationCampaign.updateMany({
    where: { id, status: "Scheduled" },
    data: { status: "Cancelled" },
  });
  const row = await prisma.notificationCampaign.findUnique({ where: { id } });
  if (!row) throw new AdminError(404, "Campaign not found");
  if (res.count === 0) throw new AdminError(409, `A ${row.status.toLowerCase()} campaign can't be cancelled`);
  return toDto(row, 0);
}

async function usersAtPromoCap(userIds: string[], cap: number, since: Date): Promise<Set<string>> {
  if (cap <= 0 || userIds.length === 0) return new Set();
  const out = new Set<string>();
  for (let i = 0; i < userIds.length; i += 5000) {
    const chunk = userIds.slice(i, i + 5000);
    const rows = await prisma.$queryRaw<{ userId: string }[]>(Prisma.sql`
      SELECT n."userId" AS "userId"
      FROM "UserNotification" n
      WHERE n."userId" IN (${Prisma.join(chunk)}) AND n."createdAt" >= ${since}
        AND n."metadata"->>'isCampaign' = 'true'
      GROUP BY n."userId" HAVING COUNT(*) >= ${cap}
    `);
    rows.forEach((r) => out.add(r.userId));
  }
  return out;
}

async function sentToday(): Promise<number> {
  const agg = await prisma.notificationCampaign.aggregate({
    _sum: { deliveredCount: true },
    where: { sentAt: { gte: startOfIstDay() } },
  });
  return agg._sum.deliveredCount ?? 0;
}

function screenToUrl(screen: string | null): string | undefined {
  switch (screen) {
    case "mall": return "cikka://mall";
    case "rewards": return "cikka://rewards";
    case "home": return "cikka://home";
    case "wallet": return "cikka://wallet/main";
    case "orders": return "cikka://orders";
    case "my-coupons": return "cikka://wallet/vouchers";
    case "payment-history":
    case "pay": return "cikka://pay";
    case "profile": return "cikka://profile";
    default: return undefined; // opens the notifications screen
  }
}

/** Sends a campaign that is already claimed (status Sending). Applies daily cap and per-user promo cap. */
async function deliverCampaign(id: string): Promise<void> {
  const c = await prisma.notificationCampaign.findUnique({ where: { id } });
  if (!c || c.status !== "Sending") return;
  try {
    const settings = await getNotificationSettings();
    let { userIds } = await resolveSegmentUserIds(c.segmentId);
    const capped = await usersAtPromoCap(userIds, settings.perUserDailyPromoCap, startOfIstDay());
    userIds = userIds.filter((u) => !capped.has(u));

    // Random sample when the campaign targets less than 100% of the audience.
    if (c.reachPercent < 100) {
      for (let i = userIds.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [userIds[i], userIds[j]] = [userIds[j], userIds[i]];
      }
      userIds = userIds.slice(0, Math.max(1, Math.ceil((userIds.length * c.reachPercent) / 100)));
    }

    const totalUsers = await prisma.user.count();
    const capUsers = Math.floor((totalUsers * settings.dailyReachCapPercent) / 100);
    const remaining = Math.max(0, capUsers - (await sentToday()));
    if (remaining <= 0) {
      await prisma.notificationCampaign.update({
        where: { id },
        data: { status: "Failed", error: "Daily reach cap reached", sentAt: new Date() },
      });
      return;
    }
    if (userIds.length > remaining) userIds = userIds.slice(0, remaining);

    let delivered = 0;
    const CONCURRENCY = 20;
    for (let i = 0; i < userIds.length; i += CONCURRENCY) {
      const batch = userIds.slice(i, i + CONCURRENCY);
      // Through the notification engine (P2 promo) so weekly caps, fatigue throttle and quiet hours all apply.
      const results = await Promise.all(
        batch.map((userId) =>
          notify({
            userId,
            type: "PROMO_CAMPAIGN",
            priority: "P2",
            title: c.title,
            body: c.body,
            url: screenToUrl(c.screen),
            data: { isCampaign: true, campaignId: c.id, segmentId: c.segmentId, campaignTitle: c.title, campaignBody: c.body, ...(c.imageUrl ? { imageUrl: c.imageUrl } : {}) },
            dedupeKey: `campaign:${c.id}:${userId}`,
          }).catch(() => null),
        ),
      );
      delivered += results.filter((r) => r && (r.status === "SENT" || r.status === "PENDING")).length;
      if (i % (CONCURRENCY * 10) === 0) {
        await prisma.notificationCampaign.update({ where: { id }, data: { deliveredCount: delivered } });
      }
    }
    await prisma.notificationCampaign.update({
      where: { id },
      data: { status: "Sent", deliveredCount: delivered, sentAt: new Date() },
    });
  } catch (err: any) {
    await prisma.notificationCampaign
      .update({ where: { id }, data: { status: "Failed", error: String(err?.message || err).slice(0, 500), sentAt: new Date() } })
      .catch(() => {});
  }
}

/** Cron tick: claim due scheduled campaigns and fail any that were interrupted mid-send. */
export async function processScheduledCampaigns(): Promise<void> {
  const now = new Date();
  await prisma.notificationCampaign.updateMany({
    where: { status: "Sending", createdAt: { lt: new Date(now.getTime() - 30 * 60_000) }, sentAt: null },
    data: { status: "Failed", error: "Interrupted (server restarted during send)", sentAt: now },
  });
  const due = await prisma.notificationCampaign.findMany({
    where: { status: "Scheduled", scheduledFor: { lte: now } },
    orderBy: { scheduledFor: "asc" },
    take: 5,
  });
  for (const c of due) {
    const claimed = await prisma.notificationCampaign.updateMany({
      where: { id: c.id, status: "Scheduled" },
      data: { status: "Sending" },
    });
    if (claimed.count === 1) await deliverCampaign(c.id);
  }
}

/* ─────────────────────────── overview / analytics ─────────────────────────── */

export async function getOverview() {
  const now = Date.now();
  const d30 = new Date(now - 30 * DAY_MS);
  const d60 = new Date(now - 60 * DAY_MS);
  const notSentinel = { category: { not: PREFS_SENTINEL_CATEGORY } };

  const [totalUsers, reachableRows, sentCur, sentPrev, readCur, readPrev, settings, today, audience, recent, notified] = await Promise.all([
    prisma.user.count(),
    prisma.userPushToken.groupBy({ by: ["userId"], where: { isActive: true } }),
    prisma.userNotification.count({ where: { ...notSentinel, createdAt: { gte: d30 } } }),
    prisma.userNotification.count({ where: { ...notSentinel, createdAt: { gte: d60, lt: d30 } } }),
    prisma.userNotification.count({ where: { ...notSentinel, read: true, createdAt: { gte: d30 } } }),
    prisma.userNotification.count({ where: { ...notSentinel, read: true, createdAt: { gte: d60, lt: d30 } } }),
    getNotificationSettings(),
    sentToday(),
    getSegments(),
    listCampaigns({ limit: 10 }),
    prisma.$queryRaw<{ cur: number; prev: number }[]>(Prisma.sql`
      SELECT COUNT(DISTINCT n."userId") FILTER (WHERE n."createdAt" >= ${d30})::int AS cur,
             COUNT(DISTINCT n."userId") FILTER (WHERE n."createdAt" >= ${d60} AND n."createdAt" < ${d30})::int AS prev
      FROM "UserNotification" n WHERE n."category" <> ${PREFS_SENTINEL_CATEGORY} AND n."createdAt" >= ${d60}`),
  ]);

  const ctrRow = await prisma.$queryRaw<{ n: number }[]>(Prisma.sql`
    SELECT COUNT(*)::int AS n FROM "UserNotification" n
    WHERE n."category" <> ${PREFS_SENTINEL_CATEGORY} AND n."createdAt" >= ${d30}
      AND COALESCE(n."readAt", n."openedAt") IS NOT NULL AND COALESCE(n."readAt", n."openedAt") <= n."createdAt" + interval '24 hours'
  `);

  const monthlyRows = await prisma.$queryRaw<{ m: Date; recipients: number; readers: number }[]>(Prisma.sql`
    SELECT date_trunc('month', n."createdAt" AT TIME ZONE 'Asia/Kolkata') AS m,
           COUNT(DISTINCT n."userId")::int AS recipients,
           COUNT(DISTINCT n."userId") FILTER (WHERE n."read")::int AS readers
    FROM "UserNotification" n
    WHERE n."category" <> ${PREFS_SENTINEL_CATEGORY} AND n."createdAt" >= now() - interval '7 months'
    GROUP BY 1 ORDER BY 1
  `);
  const monthly = monthlyRows.slice(-7).map((r) => ({
    label: new Date(r.m).toLocaleString("en-US", { month: "short", timeZone: "UTC" }),
    interested: Math.min(100, Math.round(pct(r.recipients, totalUsers))),
    engaged: Math.min(100, Math.round(pct(r.readers, r.recipients))),
  }));

  const capUsers = Math.floor((totalUsers * settings.dailyReachCapPercent) / 100);
  const n = notified[0] ?? { cur: 0, prev: 0 };
  const curPct = pct(n.cur, totalUsers);
  const prevPct = pct(n.prev, totalUsers);
  const openCur = pct(readCur, sentCur);
  const openPrev = pct(readPrev, sentPrev);
  return {
    pushReachPercent: pct(reachableRows.length, totalUsers),
    notifiedPercent30d: curPct,
    notifiedChange: prevPct > 0 ? Math.round((curPct - prevPct) * 10) / 10 : null,
    openRate: openCur,
    openRateChange: openPrev > 0 ? Math.round((openCur - openPrev) * 10) / 10 : null,
    ctr: pct(ctrRow[0]?.n ?? 0, sentCur),
    reachedTodayPercent: pct(today, totalUsers),
    dailyReachCapPercent: settings.dailyReachCapPercent,
    quotaUsedPercent: capUsers > 0 ? Math.min(100, pct(today, capUsers)) : 0,
    segments: audience.segments,
    monthly,
    recentCampaigns: recent,
  };
}

export async function getAnalytics(days: number) {
  const d = Math.min(Math.max(Math.round(days) || 30, 1), 180);
  const since = new Date(Date.now() - d * DAY_MS);
  const totalUsers = Math.max(1, await prisma.user.count());

  const byCategoryRows = await prisma.$queryRaw<{ category: string; sent: number; read: number }[]>(Prisma.sql`
    SELECT n."category" AS category, COUNT(*)::int AS sent, COUNT(*) FILTER (WHERE n."read")::int AS read
    FROM "UserNotification" n
    WHERE n."category" <> ${PREFS_SENTINEL_CATEGORY} AND n."createdAt" >= ${since}
    GROUP BY 1 ORDER BY sent DESC
  `);
  const byTemplateRows = await prisma.$queryRaw<{ key: string; sent: number; read: number }[]>(Prisma.sql`
    SELECT n."metadata"->>'templateKey' AS key, COUNT(*)::int AS sent, COUNT(*) FILTER (WHERE n."read")::int AS read
    FROM "UserNotification" n
    WHERE n."createdAt" >= ${since} AND n."metadata"->>'templateKey' IS NOT NULL
    GROUP BY 1 ORDER BY sent DESC
  `);
  const dailyRows = await prisma.$queryRaw<{ day: Date; users: number; sent: number; read: number }[]>(Prisma.sql`
    SELECT date_trunc('day', n."createdAt" AT TIME ZONE 'Asia/Kolkata') AS day,
           COUNT(DISTINCT n."userId")::int AS users,
           COUNT(*)::int AS sent, COUNT(*) FILTER (WHERE n."read")::int AS read
    FROM "UserNotification" n
    WHERE n."category" <> ${PREFS_SENTINEL_CATEGORY} AND n."createdAt" >= ${since}
    GROUP BY 1 ORDER BY 1
  `);
  const totalSent = byCategoryRows.reduce((a, r) => a + r.sent, 0);
  const nameByKey = new Map(TEMPLATE_CATALOG.map((t) => [t.key, t.name]));
  return {
    byCategory: byCategoryRows.map((r) => ({ category: r.category, sharePercent: pct(r.sent, totalSent), readRate: pct(r.read, r.sent) })),
    byTemplate: byTemplateRows.map((r) => ({ key: r.key, name: nameByKey.get(r.key) ?? r.key, sharePercent: pct(r.sent, totalSent), readRate: pct(r.read, r.sent) })),
    daily: dailyRows.map((r) => ({ date: new Date(r.day).toISOString().slice(0, 10), reachedPercent: pct(r.users, totalUsers), readRate: pct(r.read, r.sent) })),
  };
}

/* ─────────────────────────── templates (admin view) ─────────────────────────── */

export async function listTemplates() {
  const overrides = await getOverrides();
  return TEMPLATE_CATALOG.map((c) => toTemplateDto(c, overrides.get(c.key)));
}

export function toTemplateDto(c: (typeof TEMPLATE_CATALOG)[number], o?: { title: string; body: string; screen: string | null; actionLabel: string | null; enabled: boolean; updatedAt: Date; updatedBy: string | null }) {
  return {
    key: c.key,
    name: c.name,
    description: c.description,
    category: c.category,
    title: o?.title ?? c.defaultTitle,
    body: o?.body ?? c.defaultBody,
    defaultTitle: c.defaultTitle,
    defaultBody: c.defaultBody,
    variables: c.variables,
    screen: o ? o.screen : c.screen,
    actionLabel: o ? o.actionLabel : c.actionLabel,
    enabled: o?.enabled ?? true,
    isCustomised: !!o && (o.title !== c.defaultTitle || o.body !== c.defaultBody || o.screen !== c.screen || o.actionLabel !== c.actionLabel),
    updatedAt: o?.updatedAt.toISOString() ?? null,
    updatedBy: o?.updatedBy ?? null,
  };
}
