import { NextFunction, Request, RequestHandler, Response } from "express";
import { prisma } from "../config/prisma";
import { asyncHandler } from "../utils/asyncHandler";
import {
  AdminError,
  cancelCampaign,
  createCampaign,
  getAnalytics,
  getBillsOverview,
  getOverview,
  getSegments,
  listCampaigns,
  listTemplates,
  toTemplateDto,
} from "../services/notificationAdmin.service";
import { getSettingsRow, getNotificationSettings, saveNotificationSettings } from "../services/notificationSettings.service";
import {
  extractVariables,
  getCatalogEntry,
  invalidateTemplateCache,
  renderTemplate,
} from "../services/notificationTemplates.service";

/** Notification admin = SUPER_ADMIN or NOTIFICATION_ADMIN. */
export function requireNotificationAdmin(req: Request, res: Response, next: NextFunction): void {
  const role = String(req.admin?.role || "").trim().toUpperCase();
  if (role === "SUPER_ADMIN" || role === "NOTIFICATION_ADMIN") {
    next();
    return;
  }
  res.status(403).json({ error: "You don't have access to notification management" });
}

const wrap = (fn: RequestHandler): RequestHandler =>
  asyncHandler(async (req, res, next) => {
    try {
      await fn(req, res, next);
    } catch (e) {
      if (e instanceof AdminError) {
        res.status(e.status).json({ error: e.message });
        return;
      }
      throw e;
    }
  });

const adminLabel = (req: Request) => req.admin?.email || req.admin?.id || "admin";

export const overview = wrap(async (_req, res) => {
  res.json(await getOverview());
});

export const audience = wrap(async (_req, res) => {
  const { segments } = await getSegments();
  res.json({ segments });
});

export const bills = wrap(async (_req, res) => {
  res.json(await getBillsOverview());
});

export const analytics = wrap(async (req, res) => {
  res.json(await getAnalytics(Number(req.query.days) || 30));
});

/* templates */
export const templates = wrap(async (_req, res) => {
  res.json({ templates: await listTemplates() });
});

const SCREENS = new Set([
  "mall", "rewards", "home",
  "wallet", "complete-profile", "orders", "my-coupons", "payment-history", "mall-product",
  "reward-product", "security-settings", "profile", "notifications", "pay",
]);

export const updateTemplate = wrap(async (req, res) => {
  const key = String(req.params.key);
  const entry = getCatalogEntry(key);
  if (!entry) throw new AdminError(404, "Template not found");
  const existing = await prisma.notificationTemplate.findUnique({ where: { key } });

  const b = req.body || {};
  const title = typeof b.title === "string" ? b.title.trim() : existing?.title ?? entry.defaultTitle;
  const body = typeof b.body === "string" ? b.body.trim() : existing?.body ?? entry.defaultBody;
  if (!title || !body) throw new AdminError(400, "Title and message can't be empty");
  if (title.length > 120) throw new AdminError(400, "Title is too long (max 120 characters)");
  if (body.length > 500) throw new AdminError(400, "Message is too long (max 500 characters)");

  const allowed = new Set(entry.variables.map((v) => v.name));
  const unknown = [...extractVariables(title), ...extractVariables(body)].filter((n) => !allowed.has(n));
  if (unknown.length) throw new AdminError(400, `Unknown variable${unknown.length > 1 ? "s" : ""}: ${[...new Set(unknown)].map((n) => `{{${n}}}`).join(", ")}`);

  let screen = existing ? existing.screen : entry.screen;
  if ("screen" in b) {
    screen = b.screen ? String(b.screen) : null;
    if (screen && !SCREENS.has(screen)) throw new AdminError(400, "Unknown app screen");
  }
  let actionLabel = existing ? existing.actionLabel : entry.actionLabel;
  if ("actionLabel" in b) {
    actionLabel = b.actionLabel ? String(b.actionLabel).trim().slice(0, 30) : null;
  }
  const enabled = typeof b.enabled === "boolean" ? b.enabled : existing?.enabled ?? true;

  const row = await prisma.notificationTemplate.upsert({
    where: { key },
    create: { key, title, body, screen, actionLabel, enabled, updatedBy: adminLabel(req) },
    update: { title, body, screen, actionLabel, enabled, updatedBy: adminLabel(req) },
  });
  invalidateTemplateCache();
  res.json({ template: toTemplateDto(entry, row) });
});

export const resetTemplate = wrap(async (req, res) => {
  const key = String(req.params.key);
  const entry = getCatalogEntry(key);
  if (!entry) throw new AdminError(404, "Template not found");
  await prisma.notificationTemplate.deleteMany({ where: { key } });
  invalidateTemplateCache();
  res.json({ template: toTemplateDto(entry) });
});

export const previewTemplate = wrap(async (req, res) => {
  const entry = getCatalogEntry(String(req.params.key));
  if (!entry) throw new AdminError(404, "Template not found");
  const samples = Object.fromEntries(entry.variables.map((v) => [v.name, v.sample]));
  const title = renderTemplate(typeof req.body?.title === "string" ? req.body.title : entry.defaultTitle, samples);
  const body = renderTemplate(typeof req.body?.body === "string" ? req.body.body : entry.defaultBody, samples);
  res.json({ title: title.text, body: body.text, unresolved: [...new Set([...title.unresolved, ...body.unresolved])] });
});

/* settings */
export const getSettings = wrap(async (_req, res) => {
  const [settings, row] = await Promise.all([getNotificationSettings(), getSettingsRow()]);
  res.json({ settings: { ...settings, updatedAt: row?.updatedAt.toISOString() ?? null, updatedBy: row?.updatedBy ?? null } });
});

export const putSettings = wrap(async (req, res) => {
  const settings = await saveNotificationSettings(req.body, adminLabel(req));
  const row = await getSettingsRow();
  res.json({ settings: { ...settings, updatedAt: row?.updatedAt.toISOString() ?? null, updatedBy: row?.updatedBy ?? null } });
});

/* campaigns */
export const campaigns = wrap(async (req, res) => {
  res.json({
    campaigns: await listCampaigns({
      status: typeof req.query.status === "string" ? req.query.status : undefined,
      q: typeof req.query.q === "string" ? req.query.q : undefined,
      kind: typeof req.query.kind === "string" ? req.query.kind : undefined,
      limit: Number(req.query.limit) || undefined,
    }),
  });
});

export const postCampaign = wrap(async (req, res) => {
  res.status(201).json({ campaign: await createCampaign(req.body || {}, adminLabel(req)) });
});

export const postCancelCampaign = wrap(async (req, res) => {
  res.json({ campaign: await cancelCampaign(String(req.params.id)) });
});
