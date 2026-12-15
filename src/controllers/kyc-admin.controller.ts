/// <reference path="../types/express.d.ts" />
/**
 * KYC Operations Portal API — mounted at /api/kyc-admin (see routes/kyc-admin.routes.ts).
 */
import { Request, Response } from "express";
import { prisma } from "../config/prisma";
import { asyncHandler } from "../utils/asyncHandler";
import { hashPan } from "../utils/panValidation";
import { audit } from "../kyc/audit";
import { isValidIstDate, istDateOf, parseBatchId, windowsForDate, BATCH_SLOTS } from "../kyc/batch";
import {
  checkPassword,
  clearCookies,
  endSession,
  generateTempPassword,
  hashPassword,
  KYC_ROLES,
  KycRole,
  LOCK_MS,
  MAX_FAILED_ATTEMPTS,
  publicUser,
  rotateSession,
  signChallenge,
  startSession,
  verifyChallenge,
} from "../kyc/portalAuth";
import { generateTotpSecret, otpauthUrl, verifyTotp } from "../kyc/totp";
import { buildCsv } from "../kyc/tracesCsv";
import { sendKycPortalInviteEmail } from "../utils/resend";
import { applyOutcome, formatDob, importTracesResult, maskPhone, sha256Hex, sweepPendingBonuses } from "../kyc/kycService";

const FINAL = ["VERIFIED", "ACTION_REQUIRED", "REJECTED"];
const STATUSES = ["NAME_PENDING", "PENDING_REVIEW", "REVIEWED", "EXPORTED", "VERIFIED", "ACTION_REQUIRED", "REJECTED"];

/* ─────────────────────────── helpers ─────────────────────────── */

function toSubmissionDto(s: any) {
  return {
    id: s.id,
    userId: s.userId,
    batchId: s.batchId,
    attempt: s.attempt,
    firstName: s.firstName,
    lastName: s.lastName,
    fullName: `${s.firstName} ${s.lastName}`.trim(),
    dob: formatDob(new Date(s.dateOfBirth)),
    panMasked: s.panMasked,
    phoneMasked: maskPhone(s.user?.phone),
    riskFlag: s.riskFlag,
    riskReasons: Array.isArray(s.riskReasons) ? s.riskReasons : [],
    status: s.status,
    tracesResult: s.tracesResult ?? null,
    tracesReason: s.tracesReason ?? null,
    submittedAt: s.submittedAt.toISOString(),
    reviewedAt: s.reviewedAt?.toISOString() ?? null,
    reviewedBy: s.reviewedBy ?? null,
    exportedAt: s.exportedAt?.toISOString() ?? null,
    verifiedAt: s.verifiedAt?.toISOString() ?? null,
    bonusCreditedAt: s.bonusCreditedAt?.toISOString() ?? null,
    notes: s.notes ?? null,
  };
}

type Counts = {
  total: number;
  pendingReview: number;
  namePending: number;
  reviewed: number;
  exported: number;
  verified: number;
  actionRequired: number;
  rejected: number;
  flagged: number;
};

const emptyCounts = (): Counts => ({
  total: 0, pendingReview: 0, namePending: 0, reviewed: 0, exported: 0, verified: 0, actionRequired: 0, rejected: 0, flagged: 0,
});

async function countsForBatches(batchIds: string[]): Promise<Record<string, Counts>> {
  const out: Record<string, Counts> = {};
  for (const id of batchIds) out[id] = emptyCounts();
  if (!batchIds.length) return out;
  const [byStatus, flagged] = await Promise.all([
    prisma.panSubmission.groupBy({ by: ["batchId", "status"], where: { batchId: { in: batchIds } }, _count: { _all: true } }),
    prisma.panSubmission.groupBy({ by: ["batchId"], where: { batchId: { in: batchIds }, riskFlag: true }, _count: { _all: true } }),
  ]);
  const key: Record<string, keyof Counts> = {
    NAME_PENDING: "namePending", PENDING_REVIEW: "pendingReview", REVIEWED: "reviewed", EXPORTED: "exported",
    VERIFIED: "verified", ACTION_REQUIRED: "actionRequired", REJECTED: "rejected",
  };
  for (const g of byStatus) {
    const c = out[g.batchId];
    if (!c) continue;
    c.total += g._count._all;
    const k = key[g.status];
    if (k) c[k] += g._count._all;
  }
  for (const g of flagged) if (out[g.batchId]) out[g.batchId].flagged = g._count._all;
  return out;
}

function batchStatus(b: { windowEnd: Date; exportedAt: Date | null; lastResultAt: Date | null }, c: Counts) {
  if (b.lastResultAt && c.pendingReview + c.reviewed + c.exported === 0 && c.total > 0) return "RECONCILED";
  if (b.exportedAt) return "EXPORTED";
  return b.windowEnd.getTime() < Date.now() ? "CLOSED" : "OPEN";
}

async function batchesForDate(date: string) {
  const windows = windowsForDate(date);
  const rows = await prisma.kycBatch.findMany({ where: { id: { in: windows.map((w) => w.id) } } });
  const byId = new Map(rows.map((r) => [r.id, r]));
  const counts = await countsForBatches(windows.map((w) => w.id));
  return windows.map((w) => {
    const r = byId.get(w.id);
    const b = { windowEnd: w.windowEnd, exportedAt: r?.exportedAt ?? null, lastResultAt: r?.lastResultAt ?? null };
    return {
      id: w.id,
      date: w.date,
      slot: w.slot,
      label: w.label,
      windowStart: w.windowStart.toISOString(),
      windowEnd: w.windowEnd.toISOString(),
      status: batchStatus(b, counts[w.id]),
      counts: counts[w.id],
      exportedAt: r?.exportedAt?.toISOString() ?? null,
      exportedBy: r?.exportedBy ?? null,
      lastResultAt: r?.lastResultAt?.toISOString() ?? null,
    };
  });
}

const intParam = (v: unknown, def: number, min: number, max: number) => {
  const n = parseInt(String(v ?? ""), 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
};

/* ─────────────────────────── auth ─────────────────────────── */

export const login = asyncHandler(async (req: Request, res: Response) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  const password = String(req.body?.password || "");
  const user = email ? await prisma.kycPortalUser.findUnique({ where: { email } }) : null;

  if (user?.lockedUntil && user.lockedUntil > new Date()) {
    const retryAfterSeconds = Math.ceil((user.lockedUntil.getTime() - Date.now()) / 1000);
    await audit(req, "auth.login_locked", { actorId: user.id, actorEmail: user.email });
    res.status(423).json({ error: "Too many failed attempts. Try again later.", retryAfterSeconds });
    return;
  }

  // Constant-ish work whether or not the user exists (no account enumeration).
  const ok = await checkPassword(password, user?.passwordHash || "$2a$12$invalidinvalidinvalidinvalidinvalidinvalidinvalidinva");
  if (!user || !ok || !user.isActive) {
    if (user) {
      const failed = user.failedAttempts + 1;
      await prisma.kycPortalUser.update({
        where: { id: user.id },
        data: { failedAttempts: failed, lockedUntil: failed >= MAX_FAILED_ATTEMPTS ? new Date(Date.now() + LOCK_MS) : null },
      });
    }
    await audit(req, "auth.login_failed", { actorEmail: email || null || undefined });
    res.status(401).json({ error: "Incorrect email or password." });
    return;
  }

  const challengeToken = signChallenge(user.id);
  if (!user.totpEnabled || !user.totpSecret) {
    const secret = generateTotpSecret();
    await prisma.kycPortalUser.update({ where: { id: user.id }, data: { totpSecret: secret, totpEnabled: false } });
    res.json({ step: "totp_setup", challengeToken, otpauthUrl: otpauthUrl(secret, user.email), secret });
    return;
  }
  res.json({ step: "totp", challengeToken });
});

export const verifyTotpStep = asyncHandler(async (req: Request, res: Response) => {
  const userId = verifyChallenge(String(req.body?.challengeToken || ""));
  if (!userId) {
    res.status(401).json({ error: "Your sign-in expired. Please start again.", code: "CHALLENGE_EXPIRED" });
    return;
  }
  const user = await prisma.kycPortalUser.findUnique({ where: { id: userId } });
  if (!user || !user.isActive || !user.totpSecret) {
    res.status(401).json({ error: "Your sign-in expired. Please start again.", code: "CHALLENGE_EXPIRED" });
    return;
  }
  if (user.lockedUntil && user.lockedUntil > new Date()) {
    res.status(423).json({ error: "Too many failed attempts. Try again later.", retryAfterSeconds: Math.ceil((user.lockedUntil.getTime() - Date.now()) / 1000) });
    return;
  }

  const step = verifyTotp(user.totpSecret, String(req.body?.code || ""));
  if (step === null || (user.lastTotpStep !== null && step <= user.lastTotpStep)) {
    const failed = user.failedAttempts + 1;
    await prisma.kycPortalUser.update({
      where: { id: user.id },
      data: { failedAttempts: failed, lockedUntil: failed >= MAX_FAILED_ATTEMPTS ? new Date(Date.now() + LOCK_MS) : null },
    });
    await audit(req, "auth.totp_failed", { actorId: user.id, actorEmail: user.email });
    res.status(401).json({ error: "That code didn't work. Check your authenticator app and try again." });
    return;
  }

  const updated = await prisma.kycPortalUser.update({
    where: { id: user.id },
    data: { failedAttempts: 0, lockedUntil: null, lastTotpStep: step, totpEnabled: true, lastLoginAt: new Date() },
  });
  await startSession(req, res, updated);
  await audit(req, user.totpEnabled ? "auth.login" : "auth.totp_enrolled", { actorId: user.id, actorEmail: user.email });
  res.json({ user: publicUser(updated) });
});

export const refresh = asyncHandler(async (req: Request, res: Response) => {
  const user = await rotateSession(req, res);
  if (!user) {
    clearCookies(res);
    res.status(401).json({ error: "Session ended", code: "UNAUTHENTICATED" });
    return;
  }
  res.json({ user: publicUser(user) });
});

export const logout = asyncHandler(async (req: Request, res: Response) => {
  await endSession(req, res);
  await audit(req, "auth.logout");
  res.status(204).end();
});

export const me = asyncHandler(async (req: Request, res: Response) => {
  const user = await prisma.kycPortalUser.findUnique({ where: { id: req.kycUser!.id } });
  res.json({ user: publicUser(user!) });
});

/* ─────────────────────────── dashboard ─────────────────────────── */

export const stats = asyncHandler(async (req: Request, res: Response) => {
  const days = intParam(req.query.days, 30, 7, 90);
  const now = new Date();
  const since = new Date(now.getTime() - days * 86400000);
  const today = istDateOf(now);
  const yesterday = istDateOf(new Date(now.getTime() - 86400000));

  const [byStatus, flagged, bonusCredited, recent] = await Promise.all([
    prisma.panSubmission.groupBy({ by: ["status"], _count: { _all: true } }),
    prisma.panSubmission.count({ where: { riskFlag: true, status: { notIn: FINAL } } }),
    prisma.user.count({ where: { joinerBonusCreditedAt: { not: null } } }),
    prisma.panSubmission.findMany({
      where: { OR: [{ submittedAt: { gte: since } }, { verifiedAt: { gte: since } }, { resultAt: { gte: since } }] },
      select: { submittedAt: true, verifiedAt: true, resultAt: true, exportedAt: true, status: true },
    }),
  ]);

  const statusCount = (s: string) => byStatus.find((g) => g.status === s)?._count._all ?? 0;
  const totals = {
    pendingReview: statusCount("PENDING_REVIEW") + statusCount("REVIEWED"),
    namePending: statusCount("NAME_PENDING"),
    exported: statusCount("EXPORTED"),
    verified: statusCount("VERIFIED"),
    actionRequired: statusCount("ACTION_REQUIRED"),
    rejected: statusCount("REJECTED"),
    bonusCredited,
    flagged,
  };

  // Day series (IST) + today-vs-yesterday activity deltas
  const series = new Map<string, { submissions: number; verified: number }>();
  for (let i = days - 1; i >= 0; i--) series.set(istDateOf(new Date(now.getTime() - i * 86400000)), { submissions: 0, verified: 0 });
  const act = { [today]: { pendingReview: 0, exported: 0, verified: 0, actionRequired: 0 }, [yesterday]: { pendingReview: 0, exported: 0, verified: 0, actionRequired: 0 } } as Record<string, Record<string, number>>;
  for (const r of recent) {
    const sd = istDateOf(r.submittedAt);
    if (series.has(sd)) series.get(sd)!.submissions++;
    if (act[sd]) act[sd].pendingReview++;
    if (r.verifiedAt) {
      const vd = istDateOf(r.verifiedAt);
      if (series.has(vd)) series.get(vd)!.verified++;
      if (act[vd]) act[vd].verified++;
    }
    if (r.exportedAt && act[istDateOf(r.exportedAt)]) act[istDateOf(r.exportedAt)].exported++;
    if (r.status === "ACTION_REQUIRED" && r.resultAt && act[istDateOf(r.resultAt)]) act[istDateOf(r.resultAt)].actionRequired++;
  }
  const pct = (a: number, b: number) => (b === 0 ? (a > 0 ? 100 : 0) : Math.round(((a - b) / b) * 100));
  const deltas = Object.fromEntries(
    ["pendingReview", "exported", "verified", "actionRequired"].map((k) => [k, pct(act[today][k], act[yesterday][k])])
  );

  res.json({
    totals,
    deltas,
    series: [...series.entries()].map(([date, v]) => ({ date, ...v })),
    statusSplit: STATUSES.map((s) => ({ status: s, count: statusCount(s) })),
    todayBatches: await batchesForDate(today),
  });
});

/* ─────────────────────────── batches ─────────────────────────── */

export const listBatches = asyncHandler(async (req: Request, res: Response) => {
  const date = String(req.query.date || istDateOf(new Date()));
  if (!isValidIstDate(date)) {
    res.status(400).json({ error: "date must be YYYY-MM-DD" });
    return;
  }
  res.json({ items: await batchesForDate(date) });
});

export const getBatch = asyncHandler(async (req: Request, res: Response) => {
  const parsed = parseBatchId(req.params.id);
  if (!parsed) {
    res.status(404).json({ error: "Batch not found" });
    return;
  }
  const batch = (await batchesForDate(parsed.date)).find((b) => b.id === req.params.id);
  res.json({ batch });
});

export const exportBatchCsv = asyncHandler(async (req: Request, res: Response) => {
  const parsed = parseBatchId(req.params.id);
  if (!parsed) {
    res.status(404).json({ error: "Batch not found" });
    return;
  }
  const scope = req.query.scope === "all" ? "all" : "pending";
  const where: any = { batchId: req.params.id };
  if (scope === "pending") where.status = { in: ["PENDING_REVIEW", "REVIEWED", "EXPORTED"] };
  const subs = await prisma.panSubmission.findMany({ where, orderBy: { submittedAt: "asc" } });

  // Decrypted only here, streamed straight to the response, never written to disk.
  const csv = buildCsv(
    ["Sr No", "PAN", "Name", "Date of Birth", "Submission ID"],
    subs.map((s, i) => [i + 1, s.pan, `${s.firstName} ${s.lastName}`.toUpperCase(), formatDob(new Date(s.dateOfBirth)), s.id])
  );

  const now = new Date();
  const exportable = subs.filter((s) => s.status === "PENDING_REVIEW" || s.status === "REVIEWED").map((s) => s.id);
  await prisma.$transaction([
    prisma.panSubmission.updateMany({ where: { id: { in: exportable } }, data: { status: "EXPORTED", exportedAt: now } }),
    prisma.kycBatch.upsert({
      where: { id: req.params.id },
      update: { exportedAt: now, exportedBy: req.kycUser!.email },
      create: {
        id: req.params.id,
        date: parsed.date,
        slot: parsed.slot,
        windowStart: windowsForDate(parsed.date).find((w) => w.slot === parsed.slot)!.windowStart,
        windowEnd: windowsForDate(parsed.date).find((w) => w.slot === parsed.slot)!.windowEnd,
        exportedAt: now,
        exportedBy: req.kycUser!.email,
      },
    }),
    prisma.kycExport.create({ data: { batchId: req.params.id, scope, rowCount: subs.length, createdBy: req.kycUser!.email } }),
  ]);
  await audit(req, "batch.export", { targetType: "batch", targetId: req.params.id, detail: `${subs.length} rows (${scope})` });

  const label = BATCH_SLOTS.find((s) => s.slot === parsed.slot)?.label || "";
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="cikka-traces-${req.params.id}-${label.toLowerCase()}.csv"`);
  res.setHeader("Cache-Control", "no-store");
  res.send(csv);
});

/* ─────────────────────────── submissions ─────────────────────────── */

export const listSubmissions = asyncHandler(async (req: Request, res: Response) => {
  const page = intParam(req.query.page, 1, 1, 10000);
  const pageSize = intParam(req.query.pageSize, 25, 5, 100);
  const where: any = {};
  if (req.query.batchId) where.batchId = String(req.query.batchId);
  if (req.query.status) {
    const list = String(req.query.status).split(",").filter((s) => STATUSES.includes(s));
    if (list.length) where.status = { in: list };
  }
  if (req.query.flagged === "true") where.riskFlag = true;
  // Accept YYYY-MM-DD (IST calendar day, inclusive) or full ISO timestamps.
  const parseBound = (v: unknown, end: boolean) => {
    if (!v) return null;
    const s = String(v);
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return new Date(`${s}T${end ? "23:59:59.999" : "00:00:00.000"}+05:30`);
    return new Date(s);
  };
  const from = parseBound(req.query.from, false);
  const to = parseBound(req.query.to, true);
  if ((from && !isNaN(+from)) || (to && !isNaN(+to))) {
    where.submittedAt = {};
    if (from && !isNaN(+from)) where.submittedAt.gte = from;
    if (to && !isNaN(+to)) where.submittedAt.lte = to;
  }
  const q = String(req.query.q || "").trim();
  if (q) {
    const digits = q.replace(/\D/g, "");
    const upper = q.toUpperCase();
    const or: any[] = [
      { id: q },
      { firstName: { contains: q, mode: "insensitive" } },
      { lastName: { contains: q, mode: "insensitive" } },
      { panMasked: { contains: upper } },
    ];
    if (/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(upper)) or.push({ panHash: hashPan(upper) }); // full PAN → exact hash match
    if (digits.length >= 4) or.push({ user: { phone: { contains: digits } } });
    where.OR = or;
  }
  const [field, dir] = String(req.query.sort || "submittedAt:desc").split(":");
  const sortable = ["submittedAt", "status", "firstName", "lastName", "batchId"];
  const d = dir === "asc" ? "asc" : "desc";
  const orderBy: any =
    field === "fullName" ? [{ firstName: d }, { lastName: d }] : { [sortable.includes(field) ? field : "submittedAt"]: d };

  const [items, total] = await Promise.all([
    prisma.panSubmission.findMany({
      where,
      orderBy,
      skip: (page - 1) * pageSize,
      take: pageSize,
      include: { user: { select: { phone: true } } },
    }),
    prisma.panSubmission.count({ where }),
  ]);
  res.json({ items: items.map(toSubmissionDto), total, page, pageSize });
});

export const getSubmission = asyncHandler(async (req: Request, res: Response) => {
  const sub = await prisma.panSubmission.findUnique({ where: { id: req.params.id }, include: { user: { select: { phone: true } } } });
  if (!sub) {
    res.status(404).json({ error: "Submission not found" });
    return;
  }
  const logs = await prisma.kycAuditLog.findMany({
    where: { targetType: "submission", targetId: sub.id },
    orderBy: { createdAt: "asc" },
  });
  const timeline = [
    { at: sub.submittedAt.toISOString(), action: "Submitted in app", actor: null, detail: `Attempt ${sub.attempt} · batch ${sub.batchId}` },
    ...(sub.exportedAt ? [{ at: sub.exportedAt.toISOString(), action: "Exported to TRACES CSV", actor: null, detail: null }] : []),
    ...logs.map((l) => ({ at: l.createdAt.toISOString(), action: l.action, actor: l.actorEmail, detail: l.detail })),
    ...(sub.resultAt ? [{ at: sub.resultAt.toISOString(), action: `TRACES result: ${sub.tracesResult}`, actor: null, detail: sub.tracesReason }] : []),
    ...(sub.bonusCreditedAt ? [{ at: sub.bonusCreditedAt.toISOString(), action: "Joiner bonus credited", actor: null, detail: "₹50 cashback + 300 CI Points" }] : []),
  ].sort((a, b) => a.at.localeCompare(b.at));
  await audit(req, "submission.view", { targetType: "submission", targetId: sub.id });
  res.json({ submission: toSubmissionDto(sub), timeline });
});

export const revealPan = asyncHandler(async (req: Request, res: Response) => {
  const sub = await prisma.panSubmission.findUnique({ where: { id: req.params.id }, select: { id: true, pan: true } });
  if (!sub) {
    res.status(404).json({ error: "Submission not found" });
    return;
  }
  await audit(req, "submission.reveal_pan", { targetType: "submission", targetId: sub.id });
  res.setHeader("Cache-Control", "no-store");
  res.json({ pan: sub.pan });
});

export const bulkReview = asyncHandler(async (req: Request, res: Response) => {
  const ids: string[] = Array.isArray(req.body?.ids) ? req.body.ids.filter((x: unknown) => typeof x === "string").slice(0, 500) : [];
  if (!ids.length) {
    res.status(400).json({ error: "ids required" });
    return;
  }
  const r = await prisma.panSubmission.updateMany({
    where: { id: { in: ids }, status: "PENDING_REVIEW" },
    data: { status: "REVIEWED", reviewedAt: new Date(), reviewedBy: req.kycUser!.email },
  });
  await audit(req, "submission.bulk_review", { detail: `${r.count} submissions` });
  res.json({ updated: r.count });
});

export const updateSubmission = asyncHandler(async (req: Request, res: Response) => {
  const action = String(req.body?.action || "");
  const sub = await prisma.panSubmission.findUnique({ where: { id: req.params.id } });
  if (!sub) {
    res.status(404).json({ error: "Submission not found" });
    return;
  }
  const actor = req.kycUser!.email;

  if (action === "review") {
    if (sub.status !== "PENDING_REVIEW") {
      res.status(409).json({ error: "Only pending submissions can be marked reviewed." });
      return;
    }
    await prisma.panSubmission.update({ where: { id: sub.id }, data: { status: "REVIEWED", reviewedAt: new Date(), reviewedBy: actor } });
    await audit(req, "submission.review", { targetType: "submission", targetId: sub.id });
  } else if (action === "reject") {
    const reason = String(req.body?.reason || "").trim();
    if (reason.length < 5) {
      res.status(400).json({ error: "A reason (5+ characters) is required to reject." });
      return;
    }
    if (FINAL.includes(sub.status)) {
      res.status(409).json({ error: "This submission already has a final result." });
      return;
    }
    await prisma.panSubmission.update({ where: { id: sub.id }, data: { status: "REJECTED", tracesReason: reason, resultAt: new Date(), reviewedBy: actor, reviewedAt: new Date() } });
    await prisma.user.update({ where: { id: sub.userId }, data: { kycStatus: "action_required", kycReason: reason } });
    await audit(req, "submission.reject", { targetType: "submission", targetId: sub.id, detail: reason });
  } else if (action === "note") {
    const note = String(req.body?.note || "").trim().slice(0, 1000);
    if (!note) {
      res.status(400).json({ error: "Note is empty." });
      return;
    }
    const stamp = `[${new Date().toISOString()} ${actor}] ${note}`;
    await prisma.panSubmission.update({ where: { id: sub.id }, data: { notes: sub.notes ? `${sub.notes}\n${stamp}` : stamp } });
    await audit(req, "submission.note", { targetType: "submission", targetId: sub.id, detail: note });
  } else {
    res.status(400).json({ error: "Unknown action" });
    return;
  }
  const fresh = await prisma.panSubmission.findUnique({ where: { id: sub.id }, include: { user: { select: { phone: true } } } });
  res.json({ submission: toSubmissionDto(fresh) });
});

export const overrideSubmission = asyncHandler(async (req: Request, res: Response) => {
  const result = String(req.body?.result || "");
  const reason = String(req.body?.reason || "").trim();
  if (!["VALID", "INVALID"].includes(result) || reason.length < 5) {
    res.status(400).json({ error: "result (VALID|INVALID) and a reason (5+ characters) are required." });
    return;
  }
  const sub = await prisma.panSubmission.findUnique({ where: { id: req.params.id } });
  if (!sub) {
    res.status(404).json({ error: "Submission not found" });
    return;
  }
  const outcome = await applyOutcome(sub.id, result as "VALID" | "INVALID", result === "INVALID" ? reason : `Manual override: ${reason}`, req.kycUser!.email);
  if (outcome !== "applied") {
    res.status(409).json({ error: outcome === "superseded" ? "The user has submitted a newer PAN." : "This submission already has a final result." });
    return;
  }
  await audit(req, "submission.override", { targetType: "submission", targetId: sub.id, detail: `${result}: ${reason}` });
  const fresh = await prisma.panSubmission.findUnique({ where: { id: sub.id }, include: { user: { select: { phone: true } } } });
  res.json({ submission: toSubmissionDto(fresh) });
});

/* ─────────────────────────── TRACES uploads ─────────────────────────── */

export const uploadTraces = asyncHandler(async (req: Request, res: Response) => {
  const file = (req as any).file as { originalname: string; buffer: Buffer } | undefined;
  if (!file?.buffer?.length) {
    res.status(400).json({ error: "Attach the TRACES result CSV as 'file'." });
    return;
  }
  const batchId = req.body?.batchId ? String(req.body.batchId) : null;
  if (batchId && !parseBatchId(batchId)) {
    res.status(400).json({ error: "Invalid batchId" });
    return;
  }
  const text = file.buffer.toString("utf8");
  if (text.includes("\u0000")) {
    res.status(400).json({ error: "That doesn't look like a text CSV file." });
    return;
  }

  const summary = await importTracesResult(text, { batchId, actor: req.kycUser!.email, hashPan });
  const upload = await prisma.tracesUpload.create({
    data: {
      fileName: file.originalname.slice(0, 200),
      fileSha256: sha256Hex(file.buffer),
      batchId,
      uploadedBy: req.kycUser!.email,
      rows: summary.rows,
      verified: summary.verified,
      failed: summary.failed,
      unmatched: summary.unmatched,
      alreadyProcessed: summary.alreadyProcessed,
      errors: summary.errors.slice(0, 500) as any,
    },
  });
  if (batchId) await prisma.kycBatch.updateMany({ where: { id: batchId }, data: { lastResultAt: new Date() } });
  else if (summary.verified + summary.failed > 0) {
    // Stamp every batch touched by this file
    const touched = await prisma.panSubmission.findMany({
      where: { resultAt: { gte: new Date(Date.now() - 10 * 60 * 1000) } },
      select: { batchId: true },
      distinct: ["batchId"],
    });
    await prisma.kycBatch.updateMany({ where: { id: { in: touched.map((t) => t.batchId) } }, data: { lastResultAt: new Date() } });
  }
  await sweepPendingBonuses().catch(() => 0);
  await audit(req, "traces.upload", {
    targetType: "upload",
    targetId: upload.id,
    detail: `${file.originalname}: ${summary.verified} verified, ${summary.failed} failed, ${summary.unmatched} unmatched, ${summary.alreadyProcessed} already processed`,
  });
  res.json({ upload: { ...uploadDto(upload) } });
});

const uploadDto = (u: any) => ({
  id: u.id,
  fileName: u.fileName,
  batchId: u.batchId,
  uploadedAt: u.uploadedAt.toISOString(),
  uploadedBy: u.uploadedBy,
  rows: u.rows,
  verified: u.verified,
  failed: u.failed,
  unmatched: u.unmatched,
  alreadyProcessed: u.alreadyProcessed,
  errors: Array.isArray(u.errors) ? u.errors : [],
});

export const listUploads = asyncHandler(async (_req: Request, res: Response) => {
  const items = await prisma.tracesUpload.findMany({ orderBy: { uploadedAt: "desc" }, take: 100 });
  res.json({ items: items.map(uploadDto) });
});

/* ─────────────────────────── exports / audit ─────────────────────────── */

export const listExports = asyncHandler(async (_req: Request, res: Response) => {
  const items = await prisma.kycExport.findMany({ orderBy: { createdAt: "desc" }, take: 200 });
  res.json({ items: items.map((e) => ({ ...e, createdAt: e.createdAt.toISOString() })) });
});

export const listAudit = asyncHandler(async (req: Request, res: Response) => {
  const page = intParam(req.query.page, 1, 1, 10000);
  const pageSize = intParam(req.query.pageSize, 50, 10, 200);
  const where: any = {};
  if (req.query.action) where.action = { startsWith: String(req.query.action) };
  const q = String(req.query.q || "").trim();
  if (q) {
    where.OR = [
      { actorEmail: { contains: q, mode: "insensitive" } },
      { targetId: q },
      { detail: { contains: q, mode: "insensitive" } },
    ];
  }
  const [items, total] = await Promise.all([
    prisma.kycAuditLog.findMany({ where, orderBy: { createdAt: "desc" }, skip: (page - 1) * pageSize, take: pageSize }),
    prisma.kycAuditLog.count({ where }),
  ]);
  res.json({
    items: items.map((l) => ({
      id: l.id, at: l.createdAt.toISOString(), actorEmail: l.actorEmail, action: l.action,
      targetType: l.targetType, targetId: l.targetId, ip: l.ip, detail: l.detail,
    })),
    total,
  });
});

/* ─────────────────────────── team ─────────────────────────── */

const ROLE_LABEL: Record<KycRole, string> = { KYC_ADMIN: "Admin", KYC_REVIEWER: "Reviewer", KYC_VIEWER: "Viewer" };

function portalLoginUrl() {
  const base = (process.env.KYC_PORTAL_URL || (process.env.KYC_PORTAL_ORIGINS || "http://localhost:5174").split(",")[0]).trim();
  return `${base.replace(/\/+$/, "")}/login`;
}

export const listTeam = asyncHandler(async (_req: Request, res: Response) => {
  const users = await prisma.kycPortalUser.findMany({ orderBy: { createdAt: "asc" } });
  res.json({ items: users.map(publicUser) });
});

export const createTeamMember = asyncHandler(async (req: Request, res: Response) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  const name = String(req.body?.name || "").trim().slice(0, 80);
  const role = String(req.body?.role || "KYC_VIEWER") as KycRole;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !name || !KYC_ROLES.includes(role)) {
    res.status(400).json({ error: "Valid email, name and role are required." });
    return;
  }
  if (await prisma.kycPortalUser.findUnique({ where: { email } })) {
    res.status(409).json({ error: "A portal user with this email already exists." });
    return;
  }
  const tempPassword = generateTempPassword();
  const user = await prisma.kycPortalUser.create({ data: { email, name, role, passwordHash: await hashPassword(tempPassword) } });
  const mail = await sendKycPortalInviteEmail({ to: email, name, role: ROLE_LABEL[role], password: tempPassword, loginUrl: portalLoginUrl() });
  await audit(req, "team.create", { targetType: "portal_user", targetId: user.id, detail: `${email} as ${role}; invite email ${mail.success ? "sent" : "FAILED"}` });
  // The temp password is returned once so the admin can share it manually if the email fails.
  res.status(201).json({ user: publicUser(user), tempPassword, emailSent: mail.success, emailError: mail.success ? undefined : mail.error });
});

/** Re-send the invite: new temp password, TOTP re-enrolment, all sessions revoked. */
export const resetTeamMember = asyncHandler(async (req: Request, res: Response) => {
  const target = await prisma.kycPortalUser.findUnique({ where: { id: req.params.id } });
  if (!target) {
    res.status(404).json({ error: "User not found" });
    return;
  }
  if (target.id === req.kycUser!.id) {
    res.status(400).json({ error: "You can't reset your own access." });
    return;
  }
  if (!target.isActive) {
    res.status(400).json({ error: "Reactivate this member before re-sending their invite." });
    return;
  }
  const tempPassword = generateTempPassword();
  const resetAuthenticator = req.body?.resetAuthenticator !== false;
  const user = await prisma.kycPortalUser.update({
    where: { id: target.id },
    data: {
      passwordHash: await hashPassword(tempPassword),
      failedAttempts: 0,
      lockedUntil: null,
      ...(resetAuthenticator ? { totpEnabled: false, totpSecret: null, lastTotpStep: null } : {}),
    },
  });
  await prisma.kycPortalSession.updateMany({ where: { userId: target.id, revokedAt: null }, data: { revokedAt: new Date() } });
  const mail = await sendKycPortalInviteEmail({
    to: target.email, name: target.name, role: ROLE_LABEL[target.role as KycRole] || target.role,
    password: tempPassword, loginUrl: portalLoginUrl(), isReset: target.totpEnabled,
  });
  await audit(req, "team.reset", {
    targetType: "portal_user", targetId: target.id,
    detail: `${target.email}; authenticator ${resetAuthenticator ? "reset" : "kept"}; email ${mail.success ? "sent" : "FAILED"}`,
  });
  res.json({ user: publicUser(user), tempPassword, emailSent: mail.success, emailError: mail.success ? undefined : mail.error });
});

export const updateTeamMember = asyncHandler(async (req: Request, res: Response) => {
  const target = await prisma.kycPortalUser.findUnique({ where: { id: req.params.id } });
  if (!target) {
    res.status(404).json({ error: "User not found" });
    return;
  }
  if (target.id === req.kycUser!.id) {
    res.status(400).json({ error: "You can't change your own role or status." });
    return;
  }
  const data: any = {};
  if (req.body?.role !== undefined) {
    if (!KYC_ROLES.includes(req.body.role)) {
      res.status(400).json({ error: "Invalid role" });
      return;
    }
    data.role = req.body.role;
  }
  if (req.body?.isActive !== undefined) data.isActive = Boolean(req.body.isActive);
  const user = await prisma.kycPortalUser.update({ where: { id: target.id }, data });
  if (data.isActive === false) {
    await prisma.kycPortalSession.updateMany({ where: { userId: target.id, revokedAt: null }, data: { revokedAt: new Date() } });
  }
  await audit(req, "team.update", { targetType: "portal_user", targetId: target.id, detail: JSON.stringify(data) });
  res.json({ user: publicUser(user) });
});
