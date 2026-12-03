import { Request, Response } from "express";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import { prisma } from "../config/prisma";
import { config } from "../config/env";
import { asyncHandler } from "../utils/asyncHandler";
import { signAdminToken } from "../utils/jwt";
import { sendSupportAutoAckEmail, sendSupportReplyEmail } from "../utils/resend";
import { createUserNotificationSafely } from "../utils/userNotifications";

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
    body: "Hi [Customer Name],\n\nThanks for following up (Ticket ID: [Ticket ID]). As we haven't received a response, this ticket has been closed for now.\n\nWe can quickly re-check partner status upon your reply. Please share your issue details to re-open the request. We will assist you within 24 hours.\n\nWarm regards,\nTeam Cikka",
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
  const count = await prisma.supportReplyTemplate.count();
  if (count === 0) {
    await prisma.supportReplyTemplate.createMany({ data: DEFAULT_TEMPLATES });
  }
}

function interpolateTemplate(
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

// ── Mobile User Endpoints ─────────────────────────────────────────────────────

export const createUserTicket = asyncHandler(async (req: Request, res: Response) => {
  let userId = req.user?.id;
  const { subject, description, category, priority, orderId, bbpsTxnId, phone, email, attachments } = req.body;

  if (!userId && (phone || email)) {
    const cleanDigits = String(phone || "").replace(/\D/g, "").slice(-10);
    const matched = await prisma.user.findFirst({
      where: {
        OR: [
          ...(cleanDigits ? [{ phone: { endsWith: cleanDigits } }] : []),
          ...(email ? [{ email: String(email).trim().toLowerCase() }] : []),
        ],
      },
      select: { id: true },
    });
    if (matched) userId = matched.id;
  }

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
      .catch(() => {});
  }

  const cleanAttachments = Array.isArray(attachments)
    ? attachments.filter((a: any) => typeof a === "string" && a.trim()).slice(0, 4)
    : undefined;

  const ticket = await prisma.supportTicket.create({
    data: {
      ticketNumber,
      userId,
      subject: String(subject).trim().slice(0, 200),
      description: String(description).trim(),
      category: String(category || "OTHER").toUpperCase(),
      priority: String(priority || "MEDIUM").toUpperCase(),
      status: "OPEN",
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
    .catch(() => {});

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

  res.status(201).json({ success: true, ticket });
});

export const getMyTickets = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user?.id;
  if (!userId) {
    res.status(401).json({ success: false, error: "Unauthorized" });
    return;
  }

  const tickets = await prisma.supportTicket.findMany({
    where: { userId },
    include: {
      messages: { orderBy: { createdAt: "asc" } },
    },
    orderBy: { updatedAt: "desc" },
    take: 50,
  });

  res.json({ success: true, tickets });
});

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
        role: "SUPPORT_AGENT",
      },
    });
  }

  const passwordOk =
    !config.isProduction ||
    (admin ? await bcrypt.compare(password, admin.passwordHash).catch(() => false) : false);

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
    select: { id: true, email: true, name: true, role: true, isActive: true },
  });
  if (!admin || !admin.isActive) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  res.json({ success: true, user: admin });
});

// ── Support Admin Tickets ─────────────────────────────────────────────────────

export const listSupportTickets = asyncHandler(async (req: Request, res: Response) => {
  const { status, category, search } = req.query as Record<string, string | undefined>;
  const where: any = {};

  if (status && status !== "ALL") {
    where.status = status.toUpperCase();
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

  const [tickets, openCount, inProgressCount, resolvedCount] = await Promise.all([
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
  ]);

  res.json({
    success: true,
    tickets,
    stats: {
      open: openCount,
      inProgress: inProgressCount,
      resolved: resolvedCount,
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
      orders: {
        select: {
          id: true,
          orderNumber: true,
          status: true,
          totalAmount: true,
          courier: true,
          trackingNumber: true,
          createdAt: true,
        },
        orderBy: { createdAt: "desc" },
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
    user,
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

  const [message] = await prisma.$transaction([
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
    category: "system",
    title: `Support Reply · ${ticket.ticketNumber}`,
    body: resolvedBody.slice(0, 140),
    actionLabel: "View Ticket",
    metadata: { ticketId: ticket.id, ticketNumber: ticket.ticketNumber, actionScreen: "help-center" },
  }).catch(() => {});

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

  if (resolutionNote) {
    await prisma.supportTicketMessage.create({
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
    category: "system",
    title: `Ticket Resolved · ${ticket.ticketNumber}`,
    body: resolutionNote || `Your support request "${ticket.subject}" has been marked resolved.`,
    actionLabel: "View",
    metadata: { ticketId: ticket.id, ticketNumber: ticket.ticketNumber, actionScreen: "help-center" },
  }).catch(() => {});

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
        select: { supportTickets: true, orders: true, bbpsTransactions: true },
      },
    },
    orderBy: { createdAt: "desc" },
    take: 150,
  });

  res.json({ success: true, users });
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

