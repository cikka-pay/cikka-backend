import bcrypt from "bcryptjs";
import crypto from "crypto";
import { NextFunction, Request, Response } from "express";
import { config } from "../config/env";
import { prisma } from "../config/prisma";
import { asyncHandler } from "../utils/asyncHandler";
import { signAdminToken } from "../utils/jwt";
import {
  EMAIL_PREVIEW_CATALOG,
  buildSupportAutoAckHtml,
  buildSupportReplyHtml,
  getTemplatePreview,
  sendSupportAutoAckEmail,
  sendSupportReplyEmail,
  sendSupportTeamInviteEmail,
} from "../utils/resend";
import {
  emitSupportEvent,
  subscribePanelSupportEvents,
  subscribeUserSupportEvents,
} from "../utils/supportBus";
import { createUserNotificationSafely } from "../utils/userNotifications";

/**
 * Verify a Resend (Svix) webhook signature.
 * Headers: svix-id, svix-timestamp, svix-signature ("v1,<base64> v1,<base64>").
 * Secret: RESEND_INBOUND_WEBHOOK_SECRET ("whsec_<base64>").
 */
function verifyResendWebhook(req: Request): { ok: boolean; reason?: string } {
  const secret = process.env.RESEND_INBOUND_WEBHOOK_SECRET || "";
  if (!secret) {
    return config.isProduction
      ? { ok: false, reason: "Inbound webhook secret not configured" }
      : { ok: true };
  }
  const id = String(req.headers["svix-id"] || "");
  const timestamp = String(req.headers["svix-timestamp"] || "");
  const signatureHeader = String(req.headers["svix-signature"] || "");
  const rawBody: Buffer | undefined = (req as any).rawBody;
  if (!id || !timestamp || !signatureHeader || !rawBody) {
    return { ok: false, reason: "Missing signature headers" };
  }
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 5 * 60) {
    return { ok: false, reason: "Stale webhook timestamp" };
  }
  const key = Buffer.from(secret.startsWith("whsec_") ? secret.slice(6) : secret, "base64");
  const expected = crypto
    .createHmac("sha256", key)
    .update(`${id}.${timestamp}.${rawBody.toString("utf8")}`)
    .digest();
  const valid = signatureHeader.split(" ").some((part) => {
    const [, sig] = part.split(",");
    if (!sig) return false;
    const given = Buffer.from(sig, "base64");
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
  });
  return valid ? { ok: true } : { ok: false, reason: "Invalid signature" };
}

const DEFAULT_TEMPLATES = [
  // A. Existing Support Topics
  {
    title: "Gift Card Code Not Working",
    category: "GIFT_CARD_CODE",
    subject: "Update on your Gift Card issue ({{ticketNumber}})",
    body: "Hi [Customer Name],\n\nThanks for reaching out to us (Ticket ID: [Ticket ID]). We're sorry to hear you're experiencing issues with your gift card code.\n\nWe are currently checking the status with our partner brand. Please share your Order ID and code details if you haven't already so we can investigate. We will provide an update within 24 hours.\n\nWarm regards,\nTeam Cikka",
  },
  {
    title: "Balance Not Updating",
    category: "BALANCE_UPDATE",
    subject: "Balance update inquiry ({{ticketNumber}})",
    body: "Hi [Customer Name],\n\nThanks for reaching out to us (Ticket ID: [Ticket ID]). We understand your concern regarding your balance.\n\nWe are checking the update status with our systems and partner brand. Please share your transaction reference details so we can sync your wallet balance. We expect to update you within 24 hours.\n\nWarm regards,\nTeam Cikka",
  },
  {
    title: "Voucher Balance or PIN Query",
    category: "VOUCHER_QUERY",
    subject: "Voucher inquiry update ({{ticketNumber}})",
    body: "Hi [Customer Name],\n\nThank you for getting in touch (Ticket ID: [Ticket ID]). We are happy to help with your voucher inquiry.\n\nWe are currently checking the status directly with our issuer. Please share your voucher number (excluding sensitive PINs) so we can look into it. We will get back to you within 24 hours.\n\nWarm regards,\nTeam Cikka",
  },
  {
    title: "Wrong Brand or Denomination",
    category: "WRONG_VOUCHER",
    subject: "Regarding your voucher order ({{ticketNumber}})",
    body: "Hi [Customer Name],\n\nThank you for contacting us (Ticket ID: [Ticket ID]). We sincerely apologize for any mix-up with your voucher order.\n\nWe are reviewing the issue with our partner brand and internal team. Please reply with your Order ID and a screenshot of the received item. You will hear back from us within 24 hours.\n\nWarm regards,\nTeam Cikka",
  },
  {
    title: "Account & Profile Update",
    category: "ACCOUNT_PROFILE",
    subject: "Account & profile update ({{ticketNumber}})",
    body: "Hi [Customer Name],\n\nThanks for reaching out to us (Ticket ID: [Ticket ID]). We are here to help update your profile securely.\n\nWe are currently verifying account statuses across our systems. Please provide your registered mobile number and specific details to be updated. We will process your request within 24 hours.\n\nWarm regards,\nTeam Cikka",
  },
  {
    title: "Payment & Billing Enquiry",
    category: "PAYMENT_BILLING",
    subject: "Payment & billing enquiry ({{ticketNumber}})",
    body: "Hi [Customer Name],\n\nThank you for contacting Cikka Support (Ticket ID: [Ticket ID]). We understand how important payment clarity is.\n\nWe are verifying the payment status with our billing partner. Please share your Payment ID and transaction receipt. Our team will update you within 24 hours.\n\nWarm regards,\nTeam Cikka",
  },
  {
    title: "Other Assistance",
    category: "GENERAL",
    subject: "Regarding your Cikka support request ({{ticketNumber}})",
    body: "Hi [Customer Name],\n\nThanks for reaching out to us (Ticket ID: [Ticket ID]). We appreciate your query and are here to assist.\n\nWe are reviewing the status with our support team. Please reply with any specific details or attachments related to your request. We will follow up with an update within 24 hours.\n\nWarm regards,\nTeam Cikka",
  },
  {
    title: "Credit Card Bill Payment Not Reflecting",
    category: "BBPS_PAYMENT",
    subject: "Credit card bill payment update ({{ticketNumber}})",
    body: "Hi [Customer Name],\n\nThank you for getting in touch (Ticket ID: [Ticket ID]). We understand your concern regarding your credit card bill payment.\n\nWe are checking the transaction status with our payment partner. Please send over your Transaction ID and biller details. We will resolve or update this within 24 hours.\n\nWarm regards,\nTeam Cikka",
  },
  {
    title: "CI Points Not Credited",
    category: "CI_POINTS",
    subject: "CI Points credit update ({{ticketNumber}})",
    body: "Hi [Customer Name],\n\nThanks for reaching out to Cikka Support (Ticket ID: [Ticket ID]). We know how important your rewards are.\n\nWe are checking the credit status with our validation partner. Please share your Order/Transaction ID if your points are missing. We will resolve this within 24 hours.\n\nWarm regards,\nTeam Cikka",
  },
  {
    title: "Mall Order – Delivery, Damaged or Wrong Item",
    category: "MALL_ORDER",
    subject: "Cikka Mall order update ({{ticketNumber}})",
    body: "Hi [Customer Name],\n\nThank you for bringing this to our attention (Ticket ID: [Ticket ID]). We're sorry for the issue with your Cikka Mall delivery.\n\nWe are coordinating with our logistics partner to check the delivery status. Please provide your Order ID and photos of the item/packaging. We will update you within 24 hours.\n\nWarm regards,\nTeam Cikka",
  },
  {
    title: "Return or Refund Status",
    category: "RETURN_REFUND",
    subject: "Return or refund status ({{ticketNumber}})",
    body: "Hi [Customer Name],\n\nThanks for writing to us (Ticket ID: [Ticket ID]). We understand you are waiting on your refund status.\n\nWe are confirming the processing status with our banking partner. Please share your Return/Order ID so we can trace it. We will get back to you within 24 hours.\n\nWarm regards,\nTeam Cikka",
  },
  {
    title: "Login, OTP or KYC Problem",
    category: "LOGIN_OTP_KYC",
    subject: "Login, OTP or KYC assistance ({{ticketNumber}})",
    body: "Hi [Customer Name],\n\nThank you for contacting us (Ticket ID: [Ticket ID]). We apologize for any inconvenience caused by login or OTP issues.\n\nWe are checking service statuses with our verification partners. Please share your registered phone number and error screenshot. We will assist and update you within 24 hours.\n\nWarm regards,\nTeam Cikka",
  },
  {
    title: "Unauthorised Activity / Suspected Fraud",
    category: "SECURITY_FRAUD",
    subject: "Security review update ({{ticketNumber}})",
    body: "Hi [Customer Name],\n\nThanks for reaching out to us (Ticket ID: [Ticket ID]). We take security concerns very seriously and are here to support you.\n\nOur team is actively investigating account security status. Please share any details regarding the unrecognized transaction or activity. We will update you within 24 hours.\n\nWarm regards,\nTeam Cikka",
  },
  // B. Ticket Status Templates
  {
    title: "Status: Need More Information",
    category: "STATUS_NEED_INFO",
    subject: "More information needed for {{ticketNumber}}",
    body: "Hi [Customer Name],\n\nThanks for reaching out to us (Ticket ID: [Ticket ID]). We are dedicated to getting your ticket resolved smoothly.\n\nWe are checking the current information status with our support team. Please provide the requested transaction details or screenshots. We will follow up within 24 hours.\n\nWarm regards,\nTeam Cikka",
  },
  {
    title: "Status: Waiting on Partner",
    category: "STATUS_WAITING_PARTNER",
    subject: "Partner status update ({{ticketNumber}})",
    body: "Hi [Customer Name],\n\nThank you for checking in (Ticket ID: [Ticket ID]). We appreciate your patience regarding this request.\n\nWe are actively tracking partner status with our merchant team. Please share any additional notes or references if available. Expect an update within 24 hours.\n\nWarm regards,\nTeam Cikka",
  },
  {
    title: "Status: Delayed",
    category: "STATUS_DELAYED",
    subject: "Update on processing delay ({{ticketNumber}})",
    body: "Hi [Customer Name],\n\nThanks for reaching out to us (Ticket ID: [Ticket ID]). We apologize for the short delay on your request.\n\nWe are reviewing overall processing status with our fulfillment partner. Please share any updated context or order references. We will provide a complete status update within 24 hours.\n\nWarm regards,\nTeam Cikka",
  },
  {
    title: "Status: Resolved",
    category: "STATUS_RESOLVED",
    subject: "Your support ticket {{ticketNumber}} has been resolved",
    body: "Hi [Customer Name],\n\nThank you for getting in touch (Ticket ID: [Ticket ID]). We are glad to let you know your issue has been marked resolved.\n\nWe are verifying final status checks across system logs. Please let us know if any further details are needed. Should you need anything else, we will re-check within 24 hours.\n\nWarm regards,\nTeam Cikka",
  },
  {
    title: "Status: Refund Initiated",
    category: "STATUS_REFUND_INITIATED",
    subject: "Refund initiated for {{ticketNumber}}",
    body: "Hi [Customer Name],\n\nThanks for contacting us (Ticket ID: [Ticket ID]). Your refund process has been initiated successfully.\n\nWe are tracking transfer status with our banking partner. Please reply with your bank reference if you need special tracking. We will update you on settlement within 24 hours.\n\nWarm regards,\nTeam Cikka",
  },
  {
    title: "Status: Closed – No Response",
    category: "STATUS_CLOSED",
    subject: "Ticket closed due to no response ({{ticketNumber}})",
    body: "Hi [Customer Name],\n\nThanks for following up (Ticket ID: [Ticket ID]). As we haven't received a response, this ticket has been closed for now.\n\nIf you still need help, please raise a new ticket from the Cikka app and mention this Ticket ID. We will assist you within 24 hours.\n\nWarm regards,\nTeam Cikka",
  },
];

function findAutoReplyTemplate(subject: string, category: string) {
  const topicTemplates = DEFAULT_TEMPLATES.filter((t) => !t.category.startsWith("STATUS_"));
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const subNorm = norm(subject);
  const catNorm = norm(category);

  const exact =
    topicTemplates.find((t) => norm(t.title) === subNorm || norm(t.category) === catNorm) ||
    topicTemplates.find((t) => subNorm.includes(norm(t.title)) || norm(t.title).includes(subNorm));

  return exact || topicTemplates.find((t) => t.category === "GENERAL") || topicTemplates[0];
}

async function ensureDefaultTemplates() {
  const count = await prisma.supportReplyTemplate.count({ where: { channel: "USER" } });
  if (count === 0) {
    await prisma.supportReplyTemplate.createMany({ data: DEFAULT_TEMPLATES });
  }
}

export function interpolateTemplate(
  text: string,
  vars: Record<string, string | undefined | null>
): string {
  const customerName = (vars.firstName || vars.fullName || "there").trim();
  const ticketId = (vars.ticketNumber || "").trim();
  return text
    .replace(/\[Customer Name\]/gi, customerName)
    .replace(/\[Ticket ID\]/gi, ticketId)
    .replace(/\{\{(\w+)\}\}/g, (_, key) => {
      const val = vars[key];
      return val && val.trim() ? val.trim() : "";
    });
}

async function generateDailyTicketNumber(): Promise<string> {
  // Use IST (UTC+5:30) so daily counter resets cleanly at midnight IST
  const istNow = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
  const dd = String(istNow.getUTCDate()).padStart(2, "0");
  const mm = String(istNow.getUTCMonth() + 1).padStart(2, "0");
  const yy = String(istNow.getUTCFullYear()).slice(-2);
  const prefix = `#SPT-${dd}${mm}${yy}`;

  const latest = await prisma.supportTicket.findFirst({
    where: { ticketNumber: { startsWith: prefix } },
    orderBy: { ticketNumber: "desc" },
    select: { ticketNumber: true },
  });

  let nextSeq = 1;
  if (latest?.ticketNumber) {
    const tail = latest.ticketNumber.slice(prefix.length);
    const parsed = parseInt(tail, 10);
    if (Number.isFinite(parsed) && parsed >= 1) {
      nextSeq = parsed + 1;
    }
  }
  return `${prefix}${String(nextSeq).padStart(4, "0")}`;
}

async function pickAutoAssigneeId(): Promise<string | null> {
  let candidates = await prisma.adminUser.findMany({
    where: { isActive: true, role: "SUPPORT_AGENT", supportChannel: { not: "SELLER" } },
    select: { id: true },
    orderBy: { createdAt: "asc" },
  });

  if (candidates.length === 0) {
    candidates = await prisma.adminUser.findMany({
      where: { isActive: true, role: { in: ["SUPPORT_LEAD", "SUPER_ADMIN"] } },
      select: { id: true },
      orderBy: { createdAt: "asc" },
    });
  }

  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0].id;

  const [activeCounts, lastTicket] = await Promise.all([
    prisma.supportTicket.groupBy({
      by: ["assignedToId"],
      where: {
        assignedToId: { in: candidates.map((c) => c.id) },
        status: { in: ["OPEN", "IN_PROGRESS"] },
      },
      _count: { id: true },
    }),
    prisma.supportTicket.findFirst({
      where: { assignedToId: { in: candidates.map((c) => c.id) } },
      orderBy: { createdAt: "desc" },
      select: { assignedToId: true },
    }),
  ]);

  const countMap = new Map(activeCounts.map((r) => [r.assignedToId, r._count.id]));
  const lastId = lastTicket?.assignedToId;

  // Sort by lowest active workload; break ties by avoiding the most recently assigned agent
  const sorted = [...candidates].sort((a, b) => {
    const diff = (countMap.get(a.id) || 0) - (countMap.get(b.id) || 0);
    if (diff !== 0) return diff;
    if (a.id === lastId) return 1;
    if (b.id === lastId) return -1;
    return 0;
  });

  return sorted[0].id;
}

const isTicketClosed = (status: string) => status === "RESOLVED" || status === "CLOSED";
const CLOSED_TICKET_MESSAGE = "This ticket is resolved. Please raise a new ticket if you need more help.";

// ── Mobile User Endpoints ─────────────────────────────────────────────────────

export const createUserTicket = asyncHandler(async (req: Request, res: Response) => {
  // Tickets are always attributed to the signed-in user; a phone/email in the body is never used to pick an account.
  const userId = req.user?.id;
  const { subject, description, category, priority, orderId, bbpsTxnId, email, attachments } = req.body;

  if (!userId) {
    res.status(401).json({ success: false, error: "Unauthorized" });
    return;
  }

  if (!subject || !description) {
    res.status(400).json({ success: false, error: "Subject and description are required" });
    return;
  }

  const ticketNumber = await generateDailyTicketNumber();
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { name: true, email: true },
  });

  const cleanEmail = typeof email === "string" ? email.trim().toLowerCase() : "";
  const isValidTicketEmail =
    cleanEmail.includes("@") && cleanEmail !== "member@cikka.club";
  if (isValidTicketEmail && !user?.email) {
    await prisma.user
      .update({
        where: { id: userId },
        data: { email: cleanEmail },
      })
      .catch(() => { });
  }

  const cleanAttachments = Array.isArray(attachments)
    ? attachments.filter((a: any) => typeof a === "string" && a.trim()).slice(0, 4)
    : undefined;

  const autoAssignedToId = await pickAutoAssigneeId().catch(() => null);

  const ticket = await prisma.supportTicket.create({
    data: {
      ticketNumber,
      userId,
      subject: String(subject).trim().slice(0, 200),
      description: String(description).trim(),
      category: String(category || "OTHER").toUpperCase(),
      priority: String(priority || "MEDIUM").toUpperCase(),
      status: "OPEN",
      assignedToId: autoAssignedToId,
      contactEmail: isValidTicketEmail ? cleanEmail : null,
      orderId: orderId ? String(orderId) : null,
      bbpsTxnId: bbpsTxnId ? String(bbpsTxnId) : null,
      ...(cleanAttachments && cleanAttachments.length > 0 ? { attachments: cleanAttachments } : {}),
      messages: {
        create: {
          senderType: "USER",
          senderId: userId,
          senderName: user?.name || "Cikka User",
          body: String(description).trim(),
        },
      },
    },
    include: { messages: true },
  });

  await prisma.userActivityEvent
    .create({
      data: {
        userId,
        screen: "HelpCenterScreen",
        action: "TICKET_RAISED",
        metadata: { ticketNumber, category: ticket.category, subject: ticket.subject },
      },
    })
    .catch(() => { });

  const recipientEmail = (isValidTicketEmail ? cleanEmail : "") || user?.email || "";
  if (recipientEmail) {
    const autoTpl = findAutoReplyTemplate(String(subject), String(category || ""));
    const fullName = user?.name || "Cikka Member";
    const firstName = fullName.trim().split(/\s+/)[0] || "there";
    const vars = {
      firstName,
      fullName,
      ticketNumber,
      orderId: orderId ? String(orderId) : "",
      bbpsTxnId: bbpsTxnId ? String(bbpsTxnId) : "",
    };
    const autoSubject = interpolateTemplate(autoTpl.subject, vars);
    const autoBody = interpolateTemplate(autoTpl.body, vars);
    sendSupportAutoAckEmail({
      to: recipientEmail,
      userName: fullName,
      ticketNumber,
      topicTitle: autoTpl.title,
      subject: autoSubject,
      body: autoBody,
    }).catch((err) => {
      console.error("[Support Auto-Ack Email Error]", err);
    });
  }

  const firstMsg = ticket.messages?.[0];
  emitSupportEvent({
    type: "ticket_created",
    ticketId: ticket.id,
    ticketNumber: ticket.ticketNumber,
    userId,
    status: ticket.status,
    updatedAt: ticket.updatedAt.toISOString(),
    message: firstMsg
      ? {
        id: firstMsg.id,
        senderType: firstMsg.senderType,
        senderId: firstMsg.senderId,
        senderName: firstMsg.senderName,
        body: firstMsg.body,
        createdAt: firstMsg.createdAt.toISOString(),
      }
      : undefined,
  });

  res.status(201).json({ success: true, ticket });
});

export const getMyTickets = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) {
    res.status(401).json({ success: false, error: "Unauthorized" });
    return;
  }

  const statusRaw = typeof req.query.status === "string" ? req.query.status.trim().toUpperCase() : "";
  const allowedStatuses = new Set(["OPEN", "IN_PROGRESS", "RESOLVED", "CLOSED"]);
  const where: any = { userId };
  if (statusRaw && statusRaw !== "ALL") {
    const parts = statusRaw.split(",").map((s) => s.trim()).filter((s) => allowedStatuses.has(s));
    if (parts.length === 1) where.status = parts[0];
    else if (parts.length > 1) where.status = { in: parts };
  }

  const tickets = await prisma.supportTicket.findMany({
    where,
    include: {
      messages: { orderBy: { createdAt: "asc" } },
    },
    orderBy: { updatedAt: "desc" },
    take: 50,
  });

  res.json({ success: true, tickets });
});

export const getMyTicketDetail = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) {
    res.status(401).json({ success: false, error: "Unauthorized" });
    return;
  }

  const { id } = req.params;
  const ticket = await prisma.supportTicket.findFirst({
    where: { id, userId },
    include: {
      messages: { orderBy: { createdAt: "asc" } },
    },
  });

  if (!ticket) {
    res.status(404).json({ success: false, error: "Ticket not found" });
    return;
  }

  res.json({ success: true, ticket });
});

export const replyToMyTicket = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) {
    res.status(401).json({ success: false, error: "Unauthorized" });
    return;
  }

  const { id } = req.params;
  const body = String(req.body?.body || req.body?.message || "").trim();
  if (!body) {
    res.status(400).json({ success: false, error: "Reply message cannot be empty" });
    return;
  }
  if (body.length > 4000) {
    res.status(400).json({ success: false, error: "Reply message is too long" });
    return;
  }

  const existing = await prisma.supportTicket.findFirst({
    where: { id, userId },
    include: { user: { select: { name: true } } },
  });
  if (!existing) {
    res.status(404).json({ success: false, error: "Ticket not found" });
    return;
  }

  // A resolved ticket is final: a further problem needs a new ticket.
  if (isTicketClosed(existing.status)) {
    res.status(409).json({ success: false, error: CLOSED_TICKET_MESSAGE });
    return;
  }

  const [message, updatedTicket] = await prisma.$transaction([
    prisma.supportTicketMessage.create({
      data: {
        ticketId: existing.id,
        senderType: "USER",
        senderId: userId,
        senderName: existing.user?.name || "Cikka User",
        body,
      },
    }),
    prisma.supportTicket.update({
      where: { id: existing.id },
      data: { updatedAt: new Date() },
      select: { id: true, ticketNumber: true, status: true, updatedAt: true },
    }),
  ]);

  emitSupportEvent({
    type: "ticket_reply",
    ticketId: existing.id,
    ticketNumber: existing.ticketNumber,
    userId,
    status: updatedTicket.status,
    updatedAt: updatedTicket.updatedAt.toISOString(),
    message: {
      id: message.id,
      senderType: message.senderType,
      senderId: message.senderId,
      senderName: message.senderName,
      body: message.body,
      createdAt: message.createdAt.toISOString(),
    },
  });

  res.status(201).json({ success: true, message, ticket: updatedTicket });
});

export const streamUserSupportEvents = (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) {
    res.status(401).json({ success: false, error: "Unauthorized" });
    return;
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();

  res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);

  const unsubscribe = subscribeUserSupportEvents(userId, (payload) => {
    res.write(`event: support\ndata: ${JSON.stringify(payload)}\n\n`);
  });

  const heartbeat = setInterval(() => {
    res.write(`: ping\n\n`);
  }, 25000);

  req.on("close", () => {
    clearInterval(heartbeat);
    unsubscribe();
    res.end();
  });
};

export const streamPanelSupportEvents = (req: Request, res: Response) => {
  if (!req.admin?.id) {
    res.status(401).json({ success: false, error: "Unauthorized" });
    return;
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();

  res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);

  const unsubscribe = subscribePanelSupportEvents((payload) => {
    res.write(`event: support\ndata: ${JSON.stringify(payload)}\n\n`);
  });

  const heartbeat = setInterval(() => {
    res.write(`: ping\n\n`);
  }, 25000);

  req.on("close", () => {
    clearInterval(heartbeat);
    unsubscribe();
    res.end();
  });
};

export const trackUserActivity = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) {
    res.status(401).json({ success: false, error: "Unauthorized" });
    return;
  }

  const rawEvents = Array.isArray(req.body?.events)
    ? req.body.events
    : req.body?.screen && req.body?.action
      ? [req.body]
      : [];

  if (rawEvents.length === 0) {
    res.status(200).json({ success: true, recorded: 0 });
    return;
  }

  const rows = rawEvents
    .slice(0, 30)
    .filter((e: any) => e?.screen && e?.action)
    .map((e: any) => ({
      userId,
      screen: String(e.screen).slice(0, 80),
      action: String(e.action).slice(0, 80),
      metadata: e.metadata ?? undefined,
      deviceOs: e.deviceOs ? String(e.deviceOs).slice(0, 30) : null,
      appVersion: e.appVersion ? String(e.appVersion).slice(0, 30) : null,
    }));

  if (rows.length > 0) {
    await prisma.userActivityEvent.createMany({ data: rows });
  }

  res.status(201).json({ success: true, recorded: rows.length });
});

// ── Support Admin Auth ────────────────────────────────────────────────────────

export const supportAdminLogin = asyncHandler(async (req: Request, res: Response) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  const password = String(req.body?.password || "");

  if (!email || !password) {
    res.status(400).json({ error: "Email and password are required" });
    return;
  }

  let admin = await prisma.adminUser.findUnique({ where: { email } });

  // Dev-only bootstrap for Support CRM agent login
  if (
    !config.isProduction &&
    !admin &&
    email === "support@cikka.club" &&
    password === "CikkaSupport@2026"
  ) {
    const hash = await bcrypt.hash(password, 10);
    admin = await prisma.adminUser.create({
      data: {
        email: "support@cikka.club",
        name: "Cikka Support Lead",
        passwordHash: hash,
        role: "SUPER_ADMIN",
      },
    });
  }

  const passwordOk = admin
    ? await bcrypt.compare(password, admin.passwordHash).catch(() => false)
    : false;

  if (!admin || !admin.isActive || !passwordOk) {
    res.status(401).json({ error: "Invalid email or password" });
    return;
  }

  const token = signAdminToken({ id: admin.id, email: admin.email, role: admin.role });
  res.json({
    success: true,
    token,
    user: {
      id: admin.id,
      email: admin.email,
      name: admin.name,
      role: admin.role,
      supportChannel: admin.supportChannel,
    },
  });
});

export const getSupportAdminMe = asyncHandler(async (req: Request, res: Response) => {
  const adminId = req.admin?.id;
  if (!adminId) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  const admin = await prisma.adminUser.findUnique({
    where: { id: adminId },
    select: { id: true, email: true, name: true, role: true, isActive: true, supportChannel: true },
  });
  if (!admin || !admin.isActive) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  res.json({ success: true, user: admin });
});

// ── Support Admin Tickets ─────────────────────────────────────────────────────

export const listSupportTickets = asyncHandler(async (req: Request, res: Response) => {
  const { status, category, search, assignedToMe } = req.query as Record<string, string | undefined>;
  const where: any = {};

  if (status && status !== "ALL") {
    where.status = status.toUpperCase();
  }
  if (assignedToMe === "true" && req.admin?.id) {
    where.assignedToId = req.admin.id;
  }
  if (category && category !== "ALL") {
    where.category = category.toUpperCase();
  }
  if (search && search.trim()) {
    const q = search.trim();
    where.OR = [
      { ticketNumber: { contains: q, mode: "insensitive" } },
      { subject: { contains: q, mode: "insensitive" } },
      { contactEmail: { contains: q, mode: "insensitive" } },
      { orderId: { contains: q, mode: "insensitive" } },
      { bbpsTxnId: { contains: q, mode: "insensitive" } },
      { user: { name: { contains: q, mode: "insensitive" } } },
      { user: { phone: { contains: q, mode: "insensitive" } } },
      { user: { email: { contains: q, mode: "insensitive" } } },
    ];
  }

  const [tickets, openCount, inProgressCount, resolvedCount, assignedToMeCount] = await Promise.all([
    prisma.supportTicket.findMany({
      where,
      include: {
        user: {
          select: {
            id: true,
            name: true,
            phone: true,
            email: true,
          },
        },
        messages: {
          orderBy: { createdAt: "desc" },
          take: 1,
        },
        _count: { select: { messages: true } },
      },
      orderBy: { createdAt: "desc" },
      take: 150,
    }),
    prisma.supportTicket.count({ where: { status: "OPEN" } }),
    prisma.supportTicket.count({ where: { status: "IN_PROGRESS" } }),
    prisma.supportTicket.count({ where: { status: "RESOLVED" } }),
    req.admin?.id
      ? prisma.supportTicket.count({
        where: { assignedToId: req.admin.id, status: { in: ["OPEN", "IN_PROGRESS"] } },
      })
      : Promise.resolve(0),
  ]);

  res.json({
    success: true,
    tickets,
    stats: {
      open: openCount,
      inProgress: inProgressCount,
      resolved: resolvedCount,
      assignedToMe: assignedToMeCount,
      total: openCount + inProgressCount + resolvedCount,
    },
  });
});

async function buildUserCrmPayload(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      name: true,
      phone: true,
      email: true,
      phoneVerified: true,
      createdAt: true,
      savedCards: {
        select: {
          id: true,
          bankName: true,
          cardNetwork: true,
          cardType: true,
          last4: true,
          status: true,
        },
        take: 10,
      },
      bbpsTransactions: {
        select: {
          id: true,
          billerName: true,
          category: true,
          amountPaid: true,
          status: true,
          bbpsTxnId: true,
          createdAt: true,
        },
        orderBy: { createdAt: "desc" },
        take: 10,
      },
    },
  });

  if (!user) return null;

  const movements = await prisma.userActivityEvent.findMany({
    where: { userId: user.id },
    orderBy: { createdAt: "desc" },
    take: 40,
  });

  return {
    // Mall orders are not linked to customer accounts on main yet.
    user: { ...user, orders: [] as unknown[] },
    movements,
  };
}

export const getSupportTicketDetail = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const ticket = await prisma.supportTicket.findUnique({
    where: { id },
    include: {
      messages: { orderBy: { createdAt: "asc" } },
    },
  });

  if (!ticket) {
    res.status(404).json({ success: false, error: "Ticket not found" });
    return;
  }

  const userContext = await buildUserCrmPayload(ticket.userId);
  res.json({
    success: true,
    ticket,
    ...userContext,
  });
});

export const replyToSupportTicket = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const adminId = req.admin?.id || "support-agent";
  const { body, subject, templateId, sendEmail = true } = req.body;

  if (!body || !String(body).trim()) {
    res.status(400).json({ success: false, error: "Reply body is required" });
    return;
  }

  const ticket = await prisma.supportTicket.findUnique({
    where: { id },
    include: { user: true },
  });
  if (!ticket) {
    res.status(404).json({ success: false, error: "Ticket not found" });
    return;
  }

  const admin = await prisma.adminUser
    .findUnique({ where: { id: adminId }, select: { name: true } })
    .catch(() => null);

  const fullName = ticket.user.name || "Cikka Member";
  const firstName = fullName.trim().split(/\s+/)[0] || "there";
  const vars = {
    firstName,
    fullName,
    ticketNumber: ticket.ticketNumber,
    orderId: ticket.orderId || "",
    bbpsTxnId: ticket.bbpsTxnId || "",
  };

  const resolvedBody = interpolateTemplate(String(body).trim(), vars);
  const resolvedSubject = interpolateTemplate(
    String(subject || `Re: ${ticket.subject} (${ticket.ticketNumber})`),
    vars
  );

  let emailed = false;
  const recipientEmail = ticket.contactEmail || ticket.user.email;
  if (sendEmail && recipientEmail) {
    const emailRes = await sendSupportReplyEmail({
      to: recipientEmail,
      userName: fullName,
      ticketNumber: ticket.ticketNumber,
      subject: resolvedSubject,
      body: resolvedBody,
    }).catch(() => ({ success: false }));
    emailed = Boolean((emailRes as any)?.success);
  }

  const [message, updatedTicket] = await prisma.$transaction([
    prisma.supportTicketMessage.create({
      data: {
        ticketId: ticket.id,
        senderType: "AGENT",
        senderId: adminId,
        senderName: admin?.name || "Cikka Support",
        body: resolvedBody,
        templateId: templateId ? String(templateId) : null,
        sentViaEmail: emailed,
      },
    }),
    prisma.supportTicket.update({
      where: { id: ticket.id },
      data: {
        status: ticket.status === "OPEN" ? "IN_PROGRESS" : ticket.status,
        assignedToId: ticket.assignedToId || adminId,
      },
    }),
  ]);

  await createUserNotificationSafely({
    userId: ticket.userId,
    category: "communication",
    title: `Support Reply · ${ticket.ticketNumber}`,
    body: resolvedBody.slice(0, 140),
    actionLabel: "View Ticket",
    metadata: { ticketId: ticket.id, ticketNumber: ticket.ticketNumber, actionScreen: "help-support" },
  }).catch(() => { });

  emitSupportEvent({
    type: "ticket_reply",
    ticketId: ticket.id,
    ticketNumber: ticket.ticketNumber,
    userId: ticket.userId,
    status: updatedTicket.status,
    updatedAt: updatedTicket.updatedAt.toISOString(),
    message: {
      id: message.id,
      senderType: message.senderType,
      senderId: message.senderId,
      senderName: message.senderName,
      body: message.body,
      createdAt: message.createdAt.toISOString(),
    },
  });

  res.status(201).json({
    success: true,
    message,
    sentViaEmail: emailed,
  });
});

export const resolveSupportTicket = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const adminId = req.admin?.id || "support-agent";
  const resolutionNote = req.body?.note ? String(req.body.note).trim() : "";

  const ticket = await prisma.supportTicket.findUnique({ where: { id } });
  if (!ticket) {
    res.status(404).json({ success: false, error: "Ticket not found" });
    return;
  }

  const updated = await prisma.supportTicket.update({
    where: { id },
    data: {
      status: "RESOLVED",
      resolvedBy: adminId,
      resolvedAt: new Date(),
    },
  });

  let createdNote: any = null;
  if (resolutionNote) {
    createdNote = await prisma.supportTicketMessage.create({
      data: {
        ticketId: id,
        senderType: "AGENT",
        senderId: adminId,
        senderName: "Cikka Support",
        body: resolutionNote,
      },
    });
  }

  await createUserNotificationSafely({
    userId: ticket.userId,
    category: "communication",
    title: `Ticket Resolved · ${ticket.ticketNumber}`,
    body: resolutionNote || `Your support request "${ticket.subject}" has been marked resolved.`,
    actionLabel: "View",
    metadata: { ticketId: ticket.id, ticketNumber: ticket.ticketNumber, actionScreen: "help-support" },
  }).catch(() => { });

  emitSupportEvent({
    type: "ticket_status",
    ticketId: ticket.id,
    ticketNumber: ticket.ticketNumber,
    userId: ticket.userId,
    status: updated.status,
    updatedAt: updated.updatedAt.toISOString(),
    message: createdNote
      ? {
        id: createdNote.id,
        senderType: createdNote.senderType,
        senderId: createdNote.senderId,
        senderName: createdNote.senderName,
        body: createdNote.body,
        createdAt: createdNote.createdAt.toISOString(),
      }
      : undefined,
  });

  res.json({ success: true, ticket: updated });
});

export const updateSupportTicketStatus = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const adminId = req.admin?.id || "support-agent";
  const nextStatus = String(req.body?.status || "").trim().toUpperCase();
  const allowed = new Set(["OPEN", "IN_PROGRESS", "RESOLVED", "CLOSED"]);

  if (!allowed.has(nextStatus)) {
    res.status(400).json({
      success: false,
      error: "Invalid status. Allowed: OPEN, IN_PROGRESS, RESOLVED, CLOSED",
    });
    return;
  }

  const ticket = await prisma.supportTicket.findUnique({ where: { id } });
  if (!ticket) {
    res.status(404).json({ success: false, error: "Ticket not found" });
    return;
  }

  const isClosing = nextStatus === "RESOLVED" || nextStatus === "CLOSED";
  const updated = await prisma.supportTicket.update({
    where: { id },
    data: {
      status: nextStatus,
      resolvedBy: isClosing ? adminId : null,
      resolvedAt: isClosing ? ticket.resolvedAt || new Date() : null,
      assignedToId: ticket.assignedToId || adminId,
    },
  });

  const statusLabelMap: Record<string, string> = {
    OPEN: "Reopened",
    IN_PROGRESS: "In Progress",
    RESOLVED: "Resolved",
    CLOSED: "Closed",
  };
  const label = statusLabelMap[updated.status] || updated.status;

  await createUserNotificationSafely({
    userId: updated.userId,
    category: "communication",
    title: `Ticket ${label} · ${updated.ticketNumber}`,
    body: `Your support request "${ticket.subject}" is now ${label.toLowerCase()}.`,
    actionLabel: "View",
    metadata: { ticketId: updated.id, ticketNumber: updated.ticketNumber, status: updated.status, actionScreen: "help-support" },
  }).catch(() => { });

  emitSupportEvent({
    type: "ticket_status",
    ticketId: updated.id,
    ticketNumber: updated.ticketNumber,
    userId: updated.userId,
    status: updated.status,
    updatedAt: updated.updatedAt.toISOString(),
  });

  res.json({ success: true, ticket: updated });
});

// ── Support Admin Users & Movements ───────────────────────────────────────────

export const listSupportUsers = asyncHandler(async (req: Request, res: Response) => {
  const search = String(req.query.search || "").trim();
  const where: any = search
    ? {
      OR: [
        { name: { contains: search, mode: "insensitive" } },
        { phone: { contains: search, mode: "insensitive" } },
        { email: { contains: search, mode: "insensitive" } },
      ],
    }
    : {};

  const users = await prisma.user.findMany({
    where,
    select: {
      id: true,
      name: true,
      phone: true,
      email: true,
      createdAt: true,
      _count: {
        select: { supportTickets: true, bbpsTransactions: true },
      },
    },
    orderBy: { createdAt: "desc" },
    take: 150,
  });

  res.json({
    success: true,
    users: users.map((u) => ({ ...u, _count: { ...u._count, orders: 0 } })),
  });
});

export const getSupportUserDetail = asyncHandler(async (req: Request, res: Response) => {
  const { userId } = req.params;
  const payload = await buildUserCrmPayload(userId);
  if (!payload) {
    res.status(404).json({ success: false, error: "User not found" });
    return;
  }
  const tickets = await prisma.supportTicket.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
    take: 25,
  });
  res.json({ success: true, ...payload, tickets });
});

export const listUserMovements = asyncHandler(async (req: Request, res: Response) => {
  const { userId, screen, search } = req.query as Record<string, string | undefined>;
  const where: any = {};
  if (userId) where.userId = userId;
  if (screen && screen !== "ALL") where.screen = screen;
  if (search && search.trim()) {
    const q = search.trim();
    where.OR = [
      { screen: { contains: q, mode: "insensitive" } },
      { action: { contains: q, mode: "insensitive" } },
      { user: { name: { contains: q, mode: "insensitive" } } },
      { user: { phone: { contains: q, mode: "insensitive" } } },
    ];
  }

  const events = await prisma.userActivityEvent.findMany({
    where,
    include: {
      user: { select: { id: true, name: true, phone: true, email: true } },
    },
    orderBy: { createdAt: "desc" },
    take: 150,
  });

  res.json({ success: true, events });
});

// ── Reply Templates CRUD ──────────────────────────────────────────────────────

export const listReplyTemplates = asyncHandler(async (_req: Request, res: Response) => {
  await ensureDefaultTemplates();
  const templates = await prisma.supportReplyTemplate.findMany({
    where: { channel: "USER" },
    orderBy: { createdAt: "asc" },
  });
  res.json({ success: true, templates });
});

export const createReplyTemplate = asyncHandler(async (req: Request, res: Response) => {
  const { title, category, subject, body } = req.body;
  if (!title || !subject || !body) {
    res.status(400).json({ success: false, error: "Title, subject, and body are required" });
    return;
  }
  const template = await prisma.supportReplyTemplate.create({
    data: {
      title: String(title).trim(),
      category: String(category || "GENERAL").toUpperCase(),
      subject: String(subject).trim(),
      body: String(body).trim(),
    },
  });
  res.status(201).json({ success: true, template });
});

export const updateReplyTemplate = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const { title, category, subject, body, isActive } = req.body;
  const template = await prisma.supportReplyTemplate.update({
    where: { id },
    data: {
      ...(title !== undefined ? { title: String(title).trim() } : {}),
      ...(category !== undefined ? { category: String(category).toUpperCase() } : {}),
      ...(subject !== undefined ? { subject: String(subject).trim() } : {}),
      ...(body !== undefined ? { body: String(body).trim() } : {}),
      ...(isActive !== undefined ? { isActive: Boolean(isActive) } : {}),
    },
  });
  res.json({ success: true, template });
});

export const deleteReplyTemplate = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  await prisma.supportReplyTemplate.delete({ where: { id } });
  res.json({ success: true });
});

// ── Support RBAC & Team Credentials ──────────────────────────────────────────

const ALLOWED_SUPPORT_ROLES = new Set([
  "SUPER_ADMIN",
  "SUPPORT_LEAD",
  "SUPPORT_AGENT",
  "SUPPORT_VIEWER",
]);

const SUPPORT_CHANNELS = new Set(["USER", "SELLER", "ALL"]);

/** Agents and viewers only reach their own desk; admins and leads reach both. */
export function requireSupportChannel(channel: "USER" | "SELLER") {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const admin = await prisma.adminUser.findUnique({
      where: { id: req.admin?.id || "" },
      select: { role: true, supportChannel: true },
    });
    const ok =
      admin &&
      (admin.role === "SUPER_ADMIN" || admin.role === "SUPPORT_LEAD" || admin.supportChannel !== (channel === "USER" ? "SELLER" : "USER"));
    if (!ok) {
      res.status(403).json({ success: false, error: "You do not have access to this support channel" });
      return;
    }
    next();
  };
}

export function requireSupportRole(allowedRoles: string[]) {
  const allowed = new Set(allowedRoles.map((r) => r.toUpperCase()));
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const adminId = req.admin?.id;
    if (!adminId) {
      res.status(401).json({ success: false, error: "Unauthorized" });
      return;
    }
    const admin = await prisma.adminUser.findUnique({
      where: { id: adminId },
      select: { id: true, role: true, isActive: true },
    });
    if (!admin || !admin.isActive) {
      res.status(403).json({ success: false, error: "Account is inactive or revoked" });
      return;
    }
    const role = (admin.role || "").toUpperCase();
    if (!allowed.has(role)) {
      res.status(403).json({
        success: false,
        error: `Insufficient permissions (${role}). Required: ${allowedRoles.join(", ")}`,
      });
      return;
    }
    next();
  };
}

function generateReadablePassword(): string {
  return `Cikka@${crypto.randomBytes(4).toString("hex")}`;
}

export const listSupportTeam = asyncHandler(async (_req: Request, res: Response) => {
  const members = await prisma.adminUser.findMany({
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      isActive: true,
      createdAt: true,
      supportChannel: true,
      updatedAt: true,
    },
    orderBy: { createdAt: "asc" },
  });
  res.json({ success: true, members });
});

export const inviteSupportMember = asyncHandler(async (req: Request, res: Response) => {
  const { name, email, role, password, sendEmail = true, loginUrl, supportChannel } = req.body || {};
  const cleanName = String(name || "").trim();
  const cleanEmail = String(email || "").trim().toLowerCase();
  const cleanRole = String(role || "SUPPORT_AGENT").trim().toUpperCase();

  if (!cleanName || !cleanEmail || !cleanEmail.includes("@")) {
    res.status(400).json({ success: false, error: "Valid name and email are required" });
    return;
  }
  if (!ALLOWED_SUPPORT_ROLES.has(cleanRole)) {
    res.status(400).json({ success: false, error: "Invalid support role" });
    return;
  }

  const existing = await prisma.adminUser.findUnique({ where: { email: cleanEmail } });
  if (existing) {
    res.status(409).json({ success: false, error: "An account with this email already exists" });
    return;
  }

  const plainPassword = String(password || "").trim() || generateReadablePassword();
  const passwordHash = await bcrypt.hash(plainPassword, 10);

  const member = await prisma.adminUser.create({
    data: {
      name: cleanName,
      email: cleanEmail,
      role: cleanRole,
      supportChannel: SUPPORT_CHANNELS.has(supportChannel) ? supportChannel : "USER",
      passwordHash,
      isActive: true,
    },
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      isActive: true,
      createdAt: true,
      supportChannel: true,
    },
  });

  let sentViaEmail = false;
  let emailError: string | null = null;
  if (sendEmail) {
    const resolvedLoginUrl =
      (typeof loginUrl === "string" && loginUrl.trim()) ||
      (req.headers.origin ? `${req.headers.origin}/login` : undefined);
    const emailRes = await sendSupportTeamInviteEmail({
      to: cleanEmail,
      name: cleanName,
      role: cleanRole,
      password: plainPassword,
      loginUrl: resolvedLoginUrl,
      isReset: false,
    }).catch((err: any) => ({ success: false, error: err?.message || "Resend error" }));
    sentViaEmail = Boolean((emailRes as any)?.success);
    emailError = (emailRes as any)?.error || null;
  }

  res.status(201).json({
    success: true,
    member,
    tempPassword: plainPassword,
    sentViaEmail,
    emailError,
  });
});

export const updateSupportMember = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const { role, isActive, name, supportChannel } = req.body || {};

  if (id === req.admin?.id && isActive === false) {
    res.status(400).json({ success: false, error: "You cannot deactivate your own account" });
    return;
  }

  const data: any = {};
  if (name !== undefined && String(name).trim()) {
    data.name = String(name).trim();
  }
  if (role !== undefined) {
    const cleanRole = String(role).trim().toUpperCase();
    if (!ALLOWED_SUPPORT_ROLES.has(cleanRole)) {
      res.status(400).json({ success: false, error: "Invalid support role" });
      return;
    }
    if (id === req.admin?.id && cleanRole !== "SUPER_ADMIN" && cleanRole !== "SUPPORT_LEAD") {
      res.status(400).json({ success: false, error: "You cannot remove your own admin privileges" });
      return;
    }
    data.role = cleanRole;
  }
  if (SUPPORT_CHANNELS.has(supportChannel)) {
    data.supportChannel = supportChannel;
  }
  if (isActive !== undefined) {
    data.isActive = Boolean(isActive);
  }

  const member = await prisma.adminUser.update({
    where: { id },
    data,
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      isActive: true,
      createdAt: true,
      supportChannel: true,
    },
  });

  res.json({ success: true, member });
});

export const resetSupportMemberPassword = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const { password, sendEmail = true, loginUrl } = req.body || {};

  const target = await prisma.adminUser.findUnique({ where: { id } });
  if (!target) {
    res.status(404).json({ success: false, error: "Team member not found" });
    return;
  }

  const plainPassword = String(password || "").trim() || generateReadablePassword();
  const passwordHash = await bcrypt.hash(plainPassword, 10);

  await prisma.adminUser.update({
    where: { id },
    data: { passwordHash },
  });

  let sentViaEmail = false;
  let emailError: string | null = null;
  if (sendEmail) {
    const resolvedLoginUrl =
      (typeof loginUrl === "string" && loginUrl.trim()) ||
      (req.headers.origin ? `${req.headers.origin}/login` : undefined);
    const emailRes = await sendSupportTeamInviteEmail({
      to: target.email,
      name: target.name,
      role: target.role,
      password: plainPassword,
      loginUrl: resolvedLoginUrl,
      isReset: true,
    }).catch((err: any) => ({ success: false, error: err?.message || "Resend error" }));
    sentViaEmail = Boolean((emailRes as any)?.success);
    emailError = (emailRes as any)?.error || null;
  }

  res.json({
    success: true,
    email: target.email,
    tempPassword: plainPassword,
    sentViaEmail,
    emailError,
  });
});

export const deleteSupportMember = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  if (id === req.admin?.id) {
    res.status(400).json({ success: false, error: "You cannot delete your own account" });
    return;
  }
  await prisma.adminUser.delete({ where: { id } });
  res.json({ success: true });
});

// ── Master Admin Overview & Ticket Assignment ────────────────────────────────

export const getMasterOverview = asyncHandler(async (_req: Request, res: Response) => {
  const [
    totalTickets,
    openTickets,
    inProgressTickets,
    resolvedTickets,
    totalUsers,
    team,
    allTickets,
    recentReplies,
  ] = await Promise.all([
    prisma.supportTicket.count(),
    prisma.supportTicket.count({ where: { status: "OPEN" } }),
    prisma.supportTicket.count({ where: { status: "IN_PROGRESS" } }),
    prisma.supportTicket.count({ where: { status: { in: ["RESOLVED", "CLOSED"] } } }),
    prisma.user.count(),
    prisma.adminUser.findMany({
      select: { id: true, name: true, email: true, role: true, isActive: true, createdAt: true, supportChannel: true },
      orderBy: { createdAt: "asc" },
    }),
    prisma.supportTicket.findMany({
      select: {
        id: true,
        ticketNumber: true,
        subject: true,
        category: true,
        status: true,
        assignedToId: true,
        resolvedBy: true,
        createdAt: true,
        user: { select: { name: true, phone: true } },
      },
      orderBy: { createdAt: "desc" },
      take: 100,
    }),
    prisma.supportTicketMessage.findMany({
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
  ]);

  const replyCounts = await prisma.supportTicketMessage.groupBy({
    by: ["senderId"],
    where: { senderType: "AGENT" },
    _count: { id: true },
  });
  const replyMap = new Map(replyCounts.map((r) => [r.senderId, r._count.id]));

  const agentWorkload = team.map((m) => ({
    ...m,
    assignedCount: allTickets.filter((t) => t.assignedToId === m.id && t.status !== "RESOLVED" && t.status !== "CLOSED").length,
    resolvedCount: allTickets.filter((t) => t.resolvedBy === m.id).length,
    repliesCount: replyMap.get(m.id) || 0,
  }));

  const catMap = new Map<string, number>();
  for (const t of allTickets) {
    catMap.set(t.category, (catMap.get(t.category) || 0) + 1);
  }
  const categoryBreakdown = Array.from(catMap.entries())
    .map(([category, count]) => ({ category, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 6);

  const activeQueue = allTickets
    .filter((t) => t.status === "OPEN" || t.status === "IN_PROGRESS")
    .slice(0, 25);

  const resolutionRate = totalTickets > 0 ? Math.round((resolvedTickets / totalTickets) * 100) : 0;

  res.json({
    success: true,
    metrics: {
      totalTickets,
      openTickets,
      inProgressTickets,
      resolvedTickets,
      resolutionRate,
      totalUsers,
      activeAgents: team.filter((m) => m.isActive).length,
      totalTeam: team.length,
    },
    agentWorkload,
    activeQueue,
    categoryBreakdown,
    recentReplies,
  });
});

export const assignSupportTicket = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const { assignedToId } = req.body || {};

  if (assignedToId) {
    const member = await prisma.adminUser.findUnique({
      where: { id: String(assignedToId) },
      select: { id: true, isActive: true },
    });
    if (!member || !member.isActive) {
      res.status(400).json({ success: false, error: "Selected support member is invalid or inactive" });
      return;
    }
  }

  const ticket = await prisma.supportTicket.update({
    where: { id },
    data: { assignedToId: assignedToId ? String(assignedToId) : null },
    select: { id: true, ticketNumber: true, userId: true, assignedToId: true, status: true, updatedAt: true },
  });

  emitSupportEvent({
    type: "ticket_status",
    ticketId: ticket.id,
    ticketNumber: ticket.ticketNumber,
    userId: ticket.userId,
    status: ticket.status,
    updatedAt: ticket.updatedAt.toISOString(),
  });

  res.json({ success: true, ticket });
});

// ── Email Previews & Inbound Reply Webhook ───────────────────────────────────

export const listEmailPreviews = asyncHandler(async (_req: Request, res: Response) => {
  await ensureDefaultTemplates();
  const dbTemplates = await prisma.supportReplyTemplate.findMany({
    where: { isActive: true, channel: "USER" },
    orderBy: { createdAt: "asc" },
  });

  const systemPreviews = EMAIL_PREVIEW_CATALOG.map((item) => {
    const rendered = getTemplatePreview(item.key);
    return {
      key: item.key,
      label: item.label,
      group: item.key.startsWith("support_") ? "support" : "seller",
      subject: rendered.subject,
      html: rendered.html,
    };
  });

  const sampleVars = {
    firstName: "Aarav",
    fullName: "Aarav Sharma",
    ticketNumber: "#SPT-0412260001",
  };

  const autoReplyPreviews = dbTemplates.map((tpl) => {
    const resolvedSubject = interpolateTemplate(tpl.subject, sampleVars);
    const resolvedBody = interpolateTemplate(tpl.body, sampleVars);
    const isStatus = tpl.category.startsWith("STATUS_");
    return {
      key: `tpl_${tpl.id}`,
      label: tpl.title,
      group: "auto_reply",
      subject: resolvedSubject,
      html: isStatus
        ? buildSupportReplyHtml({
          userName: sampleVars.firstName,
          ticketNumber: sampleVars.ticketNumber,
          subject: resolvedSubject,
          body: resolvedBody,
        })
        : buildSupportAutoAckHtml({
          ticketNumber: sampleVars.ticketNumber,
          topicTitle: tpl.title,
          subject: resolvedSubject,
          body: resolvedBody,
        }),
    };
  });

  res.json({ success: true, previews: [...systemPreviews, ...autoReplyPreviews] });
});

export const renderSupportTemplatePreview = asyncHandler(async (req: Request, res: Response) => {
  const { subject, body, ticketNumber, userName } = req.body || {};
  const vars = {
    firstName: String(userName || "Aarav").trim(),
    fullName: String(userName || "Aarav Sharma").trim(),
    ticketNumber: String(ticketNumber || "#SPT-0412260001").trim(),
  };
  const resolvedSubject = interpolateTemplate(String(subject || "Support Update ({{ticketNumber}})"), vars);
  const resolvedBody = interpolateTemplate(String(body || ""), vars);
  const html = buildSupportReplyHtml({
    userName: vars.firstName,
    ticketNumber: vars.ticketNumber,
    subject: resolvedSubject,
    body: resolvedBody,
  });
  res.json({ success: true, subject: resolvedSubject, html });
});

function stripQuotedEmailReply(raw: string): string {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const clean: string[] = [];
  for (const line of lines) {
    if (/^on .+wrote:\s*$/i.test(line.trim())) break;
    if (/^from:\s*/i.test(line.trim())) break;
    if (line.trim().startsWith(">")) break;
    clean.push(line);
  }
  return clean.join("\n").trim() || raw.trim();
}

export const handleInboundSupportEmail = asyncHandler(async (req: Request, res: Response) => {
  const verification = verifyResendWebhook(req);
  if (!verification.ok) {
    res.status(401).json({ success: false, error: verification.reason });
    return;
  }
  const payload = req.body?.data || req.body || {};
  const subject = String(payload.subject || "");
  const rawText = String(payload.text || payload.plain || "");
  const fromRaw = String(payload.from || payload.sender || "");

  const match = `${subject} ${rawText}`.match(/#SPT-\d{10}/i);
  if (!match) {
    res.status(200).json({ success: true, ignored: true, reason: "No ticket number found" });
    return;
  }

  const ticketNumber = match[0].toUpperCase();
  const ticket = await prisma.supportTicket.findUnique({
    where: { ticketNumber },
    include: { user: { select: { id: true, name: true } } },
  });

  if (!ticket) {
    res.status(200).json({ success: true, ignored: true, reason: "Ticket not found" });
    return;
  }

  if (isTicketClosed(ticket.status)) {
    res.status(200).json({ success: true, ignored: true, reason: "Ticket is closed" });
    return;
  }

  const cleanBody = stripQuotedEmailReply(rawText) || "(Empty email reply)";
  const [message, updatedTicket] = await prisma.$transaction([
    prisma.supportTicketMessage.create({
      data: {
        ticketId: ticket.id,
        senderType: "USER",
        senderId: ticket.userId,
        senderName: ticket.user?.name || fromRaw || "Customer (Email)",
        body: cleanBody,
        sentViaEmail: true,
      },
    }),
    prisma.supportTicket.update({
      where: { id: ticket.id },
      data: { status: "OPEN" },
    }),
  ]);

  res.status(200).json({ success: true, ticketNumber, messageId: message.id });
});

