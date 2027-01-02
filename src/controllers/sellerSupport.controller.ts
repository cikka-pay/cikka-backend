import { Request, Response } from "express";
import { prisma } from "../config/prisma";
import { asyncHandler } from "../utils/asyncHandler";
import { sendSupportReplyEmail } from "../utils/resend";
import { emitSellerSupportEvent, subscribeSellerPanelSupportEvents } from "../utils/supportBus";
import { interpolateTemplate } from "./support.controller";

// Seller support desk. Panel responses mirror the app-user desk (`user` = the seller),
// so the CRM screens work unchanged for both channels.

const CATEGORIES = ["ORDERS", "PAYOUTS", "PRODUCTS", "RETURNS", "LOGISTICS", "ACCOUNT_KYC", "OTHER"];
const STATUSES = ["OPEN", "IN_PROGRESS", "RESOLVED", "CLOSED"];
const isClosed = (status: string) => status === "RESOLVED" || status === "CLOSED";

const DEFAULT_TEMPLATES = [
  ["Seller: Payout or Settlement", "PAYOUTS", "payout"],
  ["Seller: Order or Shipping Issue", "ORDERS", "order"],
  ["Seller: Product Listing", "PRODUCTS", "product listing"],
  ["Seller: Account or KYC", "ACCOUNT_KYC", "account"],
].map(([title, category, topic]) => ({
  title,
  category,
  channel: "SELLER",
  subject: `Your ${topic} request ({{ticketNumber}})`,
  body: `Hi [Customer Name],\n\nThanks for contacting Cikka Seller Support (Ticket ID: [Ticket ID]). We are checking your ${topic} query and will update you here within 24 hours.\n\nWarm regards,\nCikka Seller Support`,
}));

const sellerSelect = {
  id: true,
  businessName: true,
  phone: true,
  email: true,
  onboarding: { select: { signatoryEmail: true } },
} as const;

type SellerRow = { id: string; businessName: string; phone: string; email: string | null; onboarding?: { signatoryEmail: string | null } | null };

const asUser = (s: SellerRow) => ({
  id: s.id,
  name: s.businessName || "Cikka Seller",
  phone: s.phone,
  email: s.onboarding?.signatoryEmail || s.email,
});

function toPanel<T extends { seller: SellerRow }>({ seller, ...ticket }: T) {
  const user = asUser(seller);
  return { ...ticket, userId: seller.id, contactEmail: user.email, user };
}

function emit(
  type: "ticket_created" | "ticket_reply" | "ticket_status",
  t: { id: string; ticketNumber: string; sellerId: string; status: string; updatedAt: Date },
) {
  emitSellerSupportEvent({
    type,
    ticketId: t.id,
    ticketNumber: t.ticketNumber,
    sellerId: t.sellerId,
    status: t.status,
    updatedAt: t.updatedAt.toISOString(),
  });
}

/** In-dashboard notice (also emailed by the Notification hook unless skipEmail). */
async function notifySeller(sellerId: string, ticketId: string, title: string, body: string, skipEmail = false) {
  await prisma.notification
    .create({
      data: { sellerId, type: "SYSTEM", title, body: body.slice(0, 200), metadata: { supportTicketId: ticketId, skipEmail } },
    })
    .catch((e) => console.warn("[SellerSupport] notification failed:", e?.message || e));
}

async function pickAssigneeId(): Promise<string | null> {
  const desk = { isActive: true, supportChannel: { in: ["SELLER", "ALL"] } };
  let agents = await prisma.adminUser.findMany({ where: { ...desk, role: "SUPPORT_AGENT" }, select: { id: true } });
  if (agents.length === 0) {
    agents = await prisma.adminUser.findMany({
      where: { isActive: true, role: { in: ["SUPPORT_LEAD", "SUPER_ADMIN"] } },
      select: { id: true },
    });
  }
  if (agents.length === 0) return null;
  const load = await prisma.sellerSupportTicket.groupBy({
    by: ["assignedToId"],
    where: { assignedToId: { in: agents.map((a) => a.id) }, status: { in: ["OPEN", "IN_PROGRESS"] } },
    _count: { id: true },
  });
  const count = new Map(load.map((r) => [r.assignedToId, r._count.id]));
  return [...agents].sort((a, b) => (count.get(a.id) || 0) - (count.get(b.id) || 0))[0].id;
}

// ── Seller dashboard ─────────────────────────────────────────────────────────

export const createMyTicket = asyncHandler(async (req: Request, res: Response) => {
  const sellerId = req.seller!.id;
  const subject = String(req.body?.subject || "").trim().slice(0, 200);
  const description = String(req.body?.description || "").trim().slice(0, 4000);
  if (!subject || !description) {
    res.status(400).json({ success: false, error: "Subject and description are required" });
    return;
  }
  const category = CATEGORIES.includes(req.body?.category) ? req.body.category : "OTHER";
  const attachments = Array.isArray(req.body?.attachments)
    ? req.body.attachments.filter((a: unknown) => typeof a === "string" && a.trim()).slice(0, 4)
    : [];
  const seller = await prisma.seller.findUnique({ where: { id: sellerId }, select: sellerSelect });

  // IST date, so the daily sequence resets at midnight in India.
  const ist = new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString();
  const prefix = `#SLR-${ist.slice(8, 10)}${ist.slice(5, 7)}${ist.slice(2, 4)}`;
  const assignedToId = await pickAssigneeId().catch(() => null);

  let ticket;
  for (let attempt = 0; !ticket; attempt++) {
    const latest = await prisma.sellerSupportTicket.findFirst({
      where: { ticketNumber: { startsWith: prefix } },
      orderBy: { ticketNumber: "desc" },
      select: { ticketNumber: true },
    });
    const seq = (Number(latest?.ticketNumber.slice(prefix.length)) || 0) + 1;
    try {
      ticket = await prisma.sellerSupportTicket.create({
        data: {
          ticketNumber: `${prefix}${String(seq).padStart(4, "0")}`,
          sellerId,
          subject,
          description,
          category,
          orderId: req.body?.orderId ? String(req.body.orderId).trim().slice(0, 80) : null,
          assignedToId,
          ...(attachments.length ? { attachments } : {}),
          messages: {
            create: { senderType: "SELLER", senderId: sellerId, senderName: seller?.businessName || "Cikka Seller", body: description },
          },
        },
        include: { messages: true },
      });
    } catch (err: any) {
      // Two tickets raised at the same moment: take the next number.
      if (err?.code !== "P2002" || attempt >= 4) throw err;
    }
  }

  emit("ticket_created", ticket);
  res.status(201).json({ success: true, ticket });
});

export const listMyTickets = asyncHandler(async (req: Request, res: Response) => {
  const tickets = await prisma.sellerSupportTicket.findMany({
    where: { sellerId: req.seller!.id },
    include: { messages: { orderBy: { createdAt: "asc" } } },
    orderBy: { updatedAt: "desc" },
    take: 50,
  });
  res.json({ success: true, tickets });
});

export const replyToMyTicket = asyncHandler(async (req: Request, res: Response) => {
  const sellerId = req.seller!.id;
  const body = String(req.body?.body || "").trim().slice(0, 4000);
  if (!body) {
    res.status(400).json({ success: false, error: "Reply message cannot be empty" });
    return;
  }
  const ticket = await prisma.sellerSupportTicket.findFirst({
    where: { id: req.params.id, sellerId },
    include: { seller: { select: { businessName: true } } },
  });
  if (!ticket) {
    res.status(404).json({ success: false, error: "Ticket not found" });
    return;
  }
  if (isClosed(ticket.status)) {
    res.status(409).json({ success: false, error: "This ticket is resolved. Please raise a new ticket if you need more help." });
    return;
  }
  await prisma.sellerSupportMessage.create({
    data: { ticketId: ticket.id, senderType: "SELLER", senderId: sellerId, senderName: ticket.seller.businessName, body },
  });
  const updated = await prisma.sellerSupportTicket.update({ where: { id: ticket.id }, data: { updatedAt: new Date() } });
  emit("ticket_reply", updated);
  res.status(201).json({ success: true });
});

// ── Support panel ────────────────────────────────────────────────────────────

export const listTickets = asyncHandler(async (req: Request, res: Response) => {
  const { status, search, assignedToMe } = req.query as Record<string, string | undefined>;
  const where: any = {};
  if (status && status !== "ALL") where.status = status.toUpperCase();
  if (assignedToMe === "true") where.assignedToId = req.admin!.id;
  if (search?.trim()) {
    const q = { contains: search.trim(), mode: "insensitive" as const };
    where.OR = [
      { ticketNumber: q },
      { subject: q },
      { orderId: q },
      { seller: { businessName: q } },
      { seller: { phone: q } },
      { seller: { email: q } },
    ];
  }

  const count = (s: string) => prisma.sellerSupportTicket.count({ where: { status: s } });
  const [rows, open, inProgress, resolved, mine] = await Promise.all([
    prisma.sellerSupportTicket.findMany({
      where,
      include: { seller: { select: sellerSelect } },
      orderBy: { createdAt: "desc" },
      take: 150,
    }),
    count("OPEN"),
    count("IN_PROGRESS"),
    count("RESOLVED"),
    prisma.sellerSupportTicket.count({ where: { assignedToId: req.admin!.id, status: { in: ["OPEN", "IN_PROGRESS"] } } }),
  ]);

  res.json({
    success: true,
    tickets: rows.map(toPanel),
    stats: { open, inProgress, resolved, assignedToMe: mine, total: open + inProgress + resolved },
  });
});

export const streamTickets = (req: Request, res: Response) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();
  res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);

  const unsubscribe = subscribeSellerPanelSupportEvents((payload) => {
    res.write(`event: support\ndata: ${JSON.stringify(payload)}\n\n`);
  });
  const heartbeat = setInterval(() => res.write(`: ping\n\n`), 25000);
  req.on("close", () => {
    clearInterval(heartbeat);
    unsubscribe();
    res.end();
  });
};

export const getTicket = asyncHandler(async (req: Request, res: Response) => {
  const row = await prisma.sellerSupportTicket.findUnique({
    where: { id: req.params.id },
    include: { messages: { orderBy: { createdAt: "asc" } }, seller: { select: sellerSelect } },
  });
  if (!row) {
    res.status(404).json({ success: false, error: "Ticket not found" });
    return;
  }
  const { user, ...ticket } = toPanel(row);
  res.json({ success: true, ticket, user, movements: [] });
});

export const replyToTicket = asyncHandler(async (req: Request, res: Response) => {
  const { body, subject, templateId, sendEmail = true } = req.body || {};
  if (!String(body || "").trim()) {
    res.status(400).json({ success: false, error: "Reply body is required" });
    return;
  }
  const ticket = await prisma.sellerSupportTicket.findUnique({
    where: { id: req.params.id },
    include: { seller: { select: sellerSelect } },
  });
  if (!ticket) {
    res.status(404).json({ success: false, error: "Ticket not found" });
    return;
  }

  const admin = await prisma.adminUser.findUnique({ where: { id: req.admin!.id }, select: { name: true } });
  const user = asUser(ticket.seller);
  const vars = {
    firstName: user.name,
    fullName: user.name,
    ticketNumber: ticket.ticketNumber,
    orderId: ticket.orderId || "",
  };
  const text = interpolateTemplate(String(body).trim(), vars);

  let emailed = false;
  if (sendEmail && user.email) {
    const result = await sendSupportReplyEmail({
      to: user.email,
      userName: user.name,
      ticketNumber: ticket.ticketNumber,
      subject: interpolateTemplate(String(subject || `Re: ${ticket.subject} (${ticket.ticketNumber})`), vars),
      body: text,
    }).catch(() => ({ success: false }));
    emailed = Boolean((result as any)?.success);
  }

  const message = await prisma.sellerSupportMessage.create({
    data: {
      ticketId: ticket.id,
      senderType: "AGENT",
      senderId: req.admin!.id,
      senderName: admin?.name || "Cikka Seller Support",
      body: text,
      templateId: templateId ? String(templateId) : null,
      sentViaEmail: emailed,
    },
  });
  const updated = await prisma.sellerSupportTicket.update({
    where: { id: ticket.id },
    data: {
      status: ticket.status === "OPEN" ? "IN_PROGRESS" : ticket.status,
      assignedToId: ticket.assignedToId || req.admin!.id,
    },
  });

  await notifySeller(ticket.sellerId, ticket.id, `Support Reply · ${ticket.ticketNumber}`, text, true);
  emit("ticket_reply", updated);
  res.status(201).json({ success: true, message, sentViaEmail: emailed });
});

async function setStatus(req: Request, res: Response, status: string, note?: string) {
  const ticket = await prisma.sellerSupportTicket.findUnique({ where: { id: req.params.id } });
  if (!ticket) {
    res.status(404).json({ success: false, error: "Ticket not found" });
    return;
  }
  const updated = await prisma.sellerSupportTicket.update({
    where: { id: ticket.id },
    data: {
      status,
      resolvedBy: isClosed(status) ? req.admin!.id : null,
      resolvedAt: isClosed(status) ? ticket.resolvedAt || new Date() : null,
      assignedToId: ticket.assignedToId || req.admin!.id,
    },
  });
  if (note) {
    await prisma.sellerSupportMessage.create({
      data: { ticketId: ticket.id, senderType: "AGENT", senderId: req.admin!.id, senderName: "Cikka Seller Support", body: note },
    });
  }
  const label = status.replace("_", " ").toLowerCase();
  await notifySeller(ticket.sellerId, ticket.id, `Ticket ${label} · ${ticket.ticketNumber}`, note || `Your support request "${ticket.subject}" is now ${label}.`);
  emit("ticket_status", updated);
  res.json({ success: true, ticket: updated });
}

export const resolveTicket = asyncHandler(async (req: Request, res: Response) => {
  await setStatus(req, res, "RESOLVED", String(req.body?.note || "").trim());
});

export const updateTicketStatus = asyncHandler(async (req: Request, res: Response) => {
  const status = String(req.body?.status || "").toUpperCase();
  if (!STATUSES.includes(status)) {
    res.status(400).json({ success: false, error: `Invalid status. Allowed: ${STATUSES.join(", ")}` });
    return;
  }
  await setStatus(req, res, status);
});

export const assignTicket = asyncHandler(async (req: Request, res: Response) => {
  const assignedToId = req.body?.assignedToId ? String(req.body.assignedToId) : null;
  if (assignedToId) {
    const member = await prisma.adminUser.findUnique({ where: { id: assignedToId }, select: { isActive: true } });
    if (!member?.isActive) {
      res.status(400).json({ success: false, error: "Selected support member is invalid or inactive" });
      return;
    }
  }
  const ticket = await prisma.sellerSupportTicket.update({ where: { id: req.params.id }, data: { assignedToId } });
  emit("ticket_status", ticket);
  res.json({ success: true, ticket });
});

export const getOverview = asyncHandler(async (_req: Request, res: Response) => {
  const count = (where: any = {}) => prisma.sellerSupportTicket.count({ where });
  const [total, open, inProgress, resolved, sellers, team, tickets, recentReplies, replies] = await Promise.all([
    count(),
    count({ status: "OPEN" }),
    count({ status: "IN_PROGRESS" }),
    count({ status: { in: ["RESOLVED", "CLOSED"] } }),
    prisma.seller.count(),
    prisma.adminUser.findMany({
      select: { id: true, name: true, email: true, role: true, isActive: true, createdAt: true, supportChannel: true },
      orderBy: { createdAt: "asc" },
    }),
    prisma.sellerSupportTicket.findMany({
      include: { seller: { select: sellerSelect } },
      orderBy: { createdAt: "desc" },
      take: 100,
    }),
    prisma.sellerSupportMessage.findMany({
      where: { senderType: "AGENT" },
      select: {
        id: true,
        senderId: true,
        senderName: true,
        sentViaEmail: true,
        createdAt: true,
        ticket: { select: { id: true, ticketNumber: true, subject: true } },
      },
      orderBy: { createdAt: "desc" },
      take: 10,
    }),
    prisma.sellerSupportMessage.groupBy({ by: ["senderId"], where: { senderType: "AGENT" }, _count: { id: true } }),
  ]);

  const replyCount = new Map(replies.map((r) => [r.senderId, r._count.id]));
  const categories = new Map<string, number>();
  for (const t of tickets) categories.set(t.category, (categories.get(t.category) || 0) + 1);

  res.json({
    success: true,
    metrics: {
      totalTickets: total,
      openTickets: open,
      inProgressTickets: inProgress,
      resolvedTickets: resolved,
      resolutionRate: total ? Math.round((resolved / total) * 100) : 0,
      totalUsers: sellers,
      activeAgents: team.filter((m) => m.isActive).length,
      totalTeam: team.length,
    },
    agentWorkload: team.map((m) => ({
      ...m,
      assignedCount: tickets.filter((t) => t.assignedToId === m.id && !isClosed(t.status)).length,
      resolvedCount: tickets.filter((t) => t.resolvedBy === m.id).length,
      repliesCount: replyCount.get(m.id) || 0,
    })),
    activeQueue: tickets.filter((t) => !isClosed(t.status)).slice(0, 25).map(toPanel),
    categoryBreakdown: [...categories].map(([category, n]) => ({ category, count: n })).sort((a, b) => b.count - a.count).slice(0, 6),
    recentReplies,
  });
});

export const listTemplates = asyncHandler(async (_req: Request, res: Response) => {
  if ((await prisma.supportReplyTemplate.count({ where: { channel: "SELLER" } })) === 0) {
    await prisma.supportReplyTemplate.createMany({ data: DEFAULT_TEMPLATES });
  }
  const templates = await prisma.supportReplyTemplate.findMany({ where: { channel: "SELLER" }, orderBy: { createdAt: "asc" } });
  res.json({ success: true, templates });
});

export const createTemplate = asyncHandler(async (req: Request, res: Response) => {
  const { title, category, subject, body } = req.body || {};
  if (!title || !subject || !body) {
    res.status(400).json({ success: false, error: "Title, subject, and body are required" });
    return;
  }
  const template = await prisma.supportReplyTemplate.create({
    data: {
      title: String(title).trim(),
      category: String(category || "OTHER").toUpperCase(),
      subject: String(subject).trim(),
      body: String(body).trim(),
      channel: "SELLER",
    },
  });
  res.status(201).json({ success: true, template });
});

export const deleteTemplate = asyncHandler(async (req: Request, res: Response) => {
  await prisma.supportReplyTemplate.deleteMany({ where: { id: req.params.id, channel: "SELLER" } });
  res.json({ success: true });
});
