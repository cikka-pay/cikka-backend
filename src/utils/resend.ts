import dotenv from "dotenv";
dotenv.config();

export interface SendEmailPayload {
  to: string;
  sellerName?: string;
  token?: string;
  actionUrl?: string;
}

export interface SendRejectionEmailPayload {
  to: string;
  sellerName?: string;
  reason?: string;
  uploadLink?: string;
}

export interface SendMissingDocPayload {
  to: string;
  sellerName?: string;
  documentTitle: string;
  reason: string;
  uploadLink?: string;
}

export interface SendOtpPayload {
  to: string;
  code: string;
  purpose?: string;
}

export interface SendTeamInvitePayload {
  to: string;
  inviteeName: string;
  businessName: string;
  role: string;
  otpCode: string;
  loginUrl?: string;
}

export interface EmailLogEntry {
  id: string;
  to: string;
  subject: string;
  template: string;
  status: "SENT" | "FAILED";
  resendId?: string;
  error?: string;
  sentAt: string;
}

// In-memory circular log for admin dashboard visibility
const recentEmailLogs: EmailLogEntry[] = [];
const MAX_LOGS = 100;

export function logEmailDispatch(entry: Omit<EmailLogEntry, "id" | "sentAt">) {
  const fullEntry: EmailLogEntry = {
    ...entry,
    id: `log_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
    sentAt: new Date().toISOString(),
  };
  recentEmailLogs.unshift(fullEntry);
  if (recentEmailLogs.length > MAX_LOGS) {
    recentEmailLogs.pop();
  }
}

export function getRecentEmailLogs(): EmailLogEntry[] {
  return [...recentEmailLogs];
}

const DEFAULT_FROM_EMAIL = "noreply@cikka.club";
const SUPPORT_FROM_EMAIL = process.env.SUPPORT_FROM_EMAIL || "Cikka Support <support@cikka.club>";
const SUPPORT_REPLY_TO_EMAIL = process.env.SUPPORT_REPLY_TO_EMAIL || "support@cikka.club";
const DEFAULT_PORTAL_URL = (
  process.env.SELLER_PORTAL_URL ||
  process.env.FRONTEND_URL ||
  "https://seller.cikka.club"
).replace(/\/+$/, "");

/**
 * Core function to send emails via Resend REST API (https://api.resend.com/emails)
 * Delivers directly to all real recipient email addresses.
 */
export async function sendResendMail(options: {
  to: string;
  subject: string;
  html: string;
  templateName?: string;
  from?: string;
  replyTo?: string;
}): Promise<{ success: boolean; id?: string; error?: string }> {
  const templateName = options.templateName || "custom";
  try {
    const apiKey = (process.env.RESEND_API_KEY || "").trim();
    const fromEmail = (process.env.RESEND_FROM_EMAIL || DEFAULT_FROM_EMAIL).trim();

    if (!options.to || !options.to.includes("@")) {
      const err = `Invalid recipient email address: "${options.to}"`;
      console.error("[Resend Error]", err);
      logEmailDispatch({
        to: options.to,
        subject: options.subject,
        template: templateName,
        status: "FAILED",
        error: err,
      });
      return { success: false, error: err };
    }

    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: options.from || `Cikka Team <${fromEmail}>`,
        to: [options.to],
        subject: options.subject,
        html: options.html,
        ...(options.replyTo ? { reply_to: options.replyTo } : {}),
      }),
    });

    const data = (await response.json()) as any;

    if (!response.ok) {
      const errorMsg = data.message || "Failed to send email via Resend";
      console.error("[Resend API Error]", data);
      logEmailDispatch({
        to: options.to,
        subject: options.subject,
        template: templateName,
        status: "FAILED",
        error: errorMsg,
      });
      return { success: false, error: errorMsg };
    }

    console.log(`[Resend API Success] Email sent to ${options.to}, Resend ID: ${data.id}`);
    logEmailDispatch({
      to: options.to,
      subject: options.subject,
      template: templateName,
      status: "SENT",
      resendId: data.id,
    });

    return { success: true, id: data.id };
  } catch (error: any) {
    const errText = error?.message || "Internal email transport error";
    console.error("[Resend Exception]", error);
    logEmailDispatch({
      to: options.to,
      subject: options.subject,
      template: templateName,
      status: "FAILED",
      error: errText,
    });
    return { success: false, error: errText };
  }
}

const CIKKA_LOGO_URL = "https://seller.cikka.club/logo.png";

const SOCIAL_LINKS = {
  linkedin: "https://www.linkedin.com/company/cikkaclub/",
  x: "https://x.com/Cikkaclub",
  instagram: "https://www.instagram.com/cikka.club/",
};

// Universal email-safe PNG icons (Hosted on high-speed CDN, fully loaded by Gmail Image Proxy, Outlook, Apple Mail)
const SOCIAL_ICONS = {
  linkedin: "https://img.icons8.com/ios-filled/50/7c3aed/linkedin.png",
  x: "https://img.icons8.com/ios-filled/50/7c3aed/twitterx--v1.png",
  instagram: "https://img.icons8.com/ios-filled/50/7c3aed/instagram-new.png",
};

interface CikkaMailLayoutProps {
  subject: string;
  badge?: {
    text: string;
    type?: "purple" | "green" | "red" | "amber" | "blue";
  };
  headline: string;
  ticketNumber?: string;
  bodyHtml: string;
}

/**
 * Universal email layout matching the modern Cikka aesthetic:
 * - Minimal purplish boundary / background (#f6f3fc) replacing dark container
 * - Header block with Cikka official logo
 * - Responsive white card container preserving all merchant content
 * - Social section with LinkedIn, Instagram, and X SVG redirect links
 */
export function renderCikkaMailLayout(props: CikkaMailLayoutProps): string {
  const badgeText = props.badge?.text || "CIKKACLUB · OFFICIAL";
  const pillText = props.badge?.text
    ? props.badge.text.replace(/\s*·\s*#?SPT-[A-Z0-9]+/gi, "").trim()
    : "Cikka Support Desk";
  const displayPill =
    pillText === "SUPPORT" || pillText === "TICKET RECEIVED"
      ? "Cikka Support Desk"
      : pillText;
  const cleanHeadline = props.headline
    .replace(/\s*\(#?SPT-[A-Z0-9]+\)/gi, "")
    .replace(/\s*\(\{\{ticketNumber\}\}\)/gi, "")
    .trim();

  return `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${props.subject}</title>
  <link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700&display=swap" rel="stylesheet" />
  <style>
    body {
      margin: 0;
      padding: 0;
      background-color: #f4f4f5;
      font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      color: #09090b;
      -webkit-font-smoothing: antialiased;
    }
    p {
      font-size: 13.5px;
      line-height: 1.6;
      color: #3f3f46;
      margin: 0 0 12px 0;
    }
    .btn {
      display: inline-block;
      background-color: #09090b;
      color: #ffffff !important;
      font-weight: 600;
      font-size: 12px;
      text-decoration: none;
      padding: 11px 22px;
      border-radius: 9999px;
      margin: 10px 0;
    }
  </style>
</head>
<body style="margin:0;padding:0;background-color:#f4f4f5;font-family:'Plus Jakarta Sans',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#09090b;-webkit-font-smoothing:antialiased;">
  <table width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f4f4f5;padding:32px 14px;">
    <tr>
      <td align="center">
        <table width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:620px;background-color:#ffffff;border-radius:16px;overflow:hidden;box-shadow:0 20px 50px rgba(9,9,11,0.08);">
          <!-- Top Bar -->
          <tr>
            <td style="padding:20px 28px 16px 28px;border-bottom:1px solid #f4f4f5;">
              <table width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td align="left" valign="middle">
                    <table cellpadding="0" cellspacing="0" border="0">
                      <tr>
                        <td valign="middle" style="padding-right:8px;">
                          <img src="${CIKKA_LOGO_URL}" alt="Cikka" width="24" height="24" style="display:block;width:24px;height:24px;object-fit:contain;border-radius:6px;border:0;" />
                        </td>
                        <td valign="middle">
                          <span style="font-size:15px;font-weight:700;letter-spacing:-0.02em;color:#09090b;">Cikka</span>
                        </td>
                      </tr>
                    </table>
                  </td>
                  <td align="right" valign="middle">
                    <a href="mailto:support@cikka.club" style="font-size:11.5px;font-weight:500;color:#52525b;text-decoration:none;">Cikka Support</a>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Hero Heading & Pill CTA -->
          <tr>
            <td align="center" style="padding:34px 32px 24px 32px;">
              <div style="font-size:11px;font-weight:500;color:#52525b;margin-bottom:14px;">
                &#9679; ${badgeText}
              </div>
              <h1 style="margin:0 0 10px 0;font-size:30px;line-height:1.15;font-weight:600;letter-spacing:-0.03em;color:#09090b;">
                ${cleanHeadline}
              </h1>
              <p style="margin:0 0 22px 0;font-size:13px;line-height:1.5;color:#52525b;max-width:440px;">
                Official update from Team Cikka. Review the details below.
              </p>
              <table cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td>
                    <a href="mailto:support@cikka.club" style="display:inline-block;background-color:#09090b;color:#ffffff;font-size:12px;font-weight:600;text-decoration:none;padding:11px 22px;border-radius:9999px;">Contact Support</a>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Painterly Showcase Card with Floating White Content Box -->
          <tr>
            <td style="padding:6px 28px 26px 28px;">
              <table width="100%" cellpadding="0" cellspacing="0" border="0" style="border-radius:20px;overflow:hidden;background:linear-gradient(125deg,#134e4a 0%,#2e6f5e 28%,#7aa29c 55%,#93c5fd 78%,#dbeafe 100%);padding:22px 22px 24px 22px;">
                <tr>
                  <td align="left" style="padding-bottom:16px;">
                    <span style="display:inline-block;background-color:rgba(9,9,11,0.42);color:#ffffff;font-size:11px;font-weight:500;padding:5px 11px;border-radius:9999px;">
                      &#10022; ${displayPill === "Cikka Support Desk" ? "Cikka Support" : displayPill}
                    </span>
                  </td>
                </tr>
                <tr>
                  <td align="center">
                    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:480px;background-color:#ffffff;border-radius:16px;padding:22px 24px;box-shadow:0 18px 40px rgba(0,0,0,0.16);text-align:left;">
                      <tr>
                        <td style="font-size:13.5px;line-height:1.6;color:#27272a;">
                          ${props.bodyHtml}
                        </td>
                      </tr>
                    </table>
                  </td>
                </tr>
                <tr>
                  <td align="center" style="padding-top:14px;font-size:10.5px;color:#ffffff;">
                    Need help? Reply directly or write to support@cikka.club.
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Editorial Two-Tone Statement -->
          <tr>
            <td align="center" style="padding:14px 36px 26px 36px;">
              <p style="margin:0;font-size:20px;line-height:1.38;font-weight:500;letter-spacing:-0.025em;color:#09090b;max-width:470px;">
                Cikka keeps every order, reward, and support request <span style="color:#a1a1aa;">clear and tracked.</span> Reach out anytime <span style="color:#a1a1aa;">if you need assistance.</span>
              </p>
            </td>
          </tr>

          <!-- Bottom Dark Rounded Pill Bar -->
          <tr>
            <td style="padding:0 28px 24px 28px;">
              <table width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#09090b;border-radius:16px;padding:14px 18px;">
                <tr>
                  <td align="left" valign="middle" style="color:#ffffff;font-size:12px;line-height:1.45;">
                    <strong style="font-weight:600;">Team Cikka</strong><br/>
                    <span style="color:#a1a1aa;font-size:11px;">support@cikka.club &middot; Cikka Club</span>
                  </td>
                  <td align="right" valign="middle">
                    <a href="mailto:support@cikka.club" style="display:inline-block;background-color:#ffffff;color:#09090b;font-size:11.5px;font-weight:600;text-decoration:none;padding:9px 18px;border-radius:9999px;">Contact Us</a>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Compact Social Links -->
          <tr>
            <td align="center" style="padding:4px 28px 24px 28px;font-size:11px;color:#71717a;">
              <a href="${SOCIAL_LINKS.linkedin}" style="color:#52525b;text-decoration:none;margin:0 8px;">LinkedIn</a> &middot;
              <a href="${SOCIAL_LINKS.x}" style="color:#52525b;text-decoration:none;margin:0 8px;">X</a> &middot;
              <a href="${SOCIAL_LINKS.instagram}" style="color:#52525b;text-decoration:none;margin:0 8px;">Instagram</a>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>
  `.trim();
}

/**
 * Builders for all 6 template flows
 */
export function buildWaitlistReviewHtml(sellerName: string): string {
  const subject = "We've received your seller application";
  const bodyHtml = `
    <p>Hi <strong style="color: #0f172a;">${sellerName}</strong>,</p>
    <p>Got it &mdash; your seller onboarding application and verification documents have safely landed with our onboarding compliance team.</p>
    
    <div style="background: #f4f4f5; border: 1px solid #e4e4e7; border-radius: 12px; padding: 14px 18px; margin: 20px 0;">
      <p style="margin: 0; font-size: 13px; color: #09090b; font-weight: 600;">&#9203; Standard Review SLA: 3 to 4 business hours</p>
    </div>

    <p>Our merchant operations team is currently verifying your GSTIN, PAN, and banking credentials. If any document needs clarification, we will notify you directly here in your inbox.</p>
    <p>No further action is required from you right now. You can track your real-time status anytime in the seller portal.</p>

    <div style="text-align: center; margin: 26px 0 10px 0;">
      <a href="${DEFAULT_PORTAL_URL}/onboarding" style="display: inline-block; background: #09090b; color: #ffffff !important; font-weight: 600; font-size: 12px; text-decoration: none; padding: 12px 26px; border-radius: 9999px;">
        Check Application Status &rarr;
      </a>
    </div>
  `;

  return renderCikkaMailLayout({
    subject,
    badge: { text: "SELLER • APPLICATION UNDER REVIEW", type: "purple" },
    headline: "We've received your seller application",
    bodyHtml,
  });
}

export function buildSellerWelcomeHtml(sellerName: string, actionUrl?: string): string {
  const targetUrl = actionUrl || `${DEFAULT_PORTAL_URL}/merchant-agreement`;
  const subject = `Welcome to Cikka, ${sellerName} — Review & Sign Merchant Agreement`;
  const bodyHtml = `
    <p>Hi <strong style="color: #0f172a;">${sellerName}</strong>,</p>
    <p>Congratulations! Your <strong>Cikka</strong> merchant store application has been approved by our verification team.</p>
    
    <p>Please review and e-sign your <strong>Merchant Agreement &amp; Commercial Terms</strong> to complete activation and launch your live dashboard:</p>
    <ol style="font-size: 14px; line-height: 1.8; color: #334155; padding-left: 20px; margin: 16px 0;">
      <li style="margin-bottom: 8px;"><strong>Review &amp; Sign Agreement:</strong> Confirm your approved commission structure &amp; settlement cycle to activate your dashboard.</li>
      <li style="margin-bottom: 8px;"><strong>Add Your Products:</strong> Create your product catalog or sync your existing inventory.</li>
      <li style="margin-bottom: 8px;"><strong>Track Orders &amp; Settlements:</strong> Monitor live orders and automatic bank settlements.</li>
    </ol>

    <div style="text-align: center; margin: 28px 0 14px 0;">
      <a href="${targetUrl}" style="display: inline-block; background: #09090b; color: #ffffff !important; font-weight: 600; font-size: 12px; text-decoration: none; padding: 12px 26px; border-radius: 9999px;">
        Review &amp; Sign Merchant Agreement &rarr;
      </a>
    </div>

    <p style="margin-top: 20px;">If you get stuck anywhere, our team is one email away at <a href="mailto:support@cikka.club" style="color: #09090b; text-decoration: underline; font-weight: 600;">support@cikka.club</a>.</p>
    <p>Excited to have you with us,</p>
  `;

  return renderCikkaMailLayout({
    subject,
    badge: { text: "SELLER • APPLICATION APPROVED • ACTION REQUIRED", type: "green" },
    headline: `Welcome to Cikka, ${sellerName}`,
    bodyHtml,
  });
}

export function buildSellerRejectionHtml(sellerName: string, reason: string, uploadLink: string): string {
  const subject = "Action Required: Update your Cikka seller verification details";
  const bodyHtml = `
    <p>Hi <strong style="color: #0f172a;">${sellerName}</strong>,</p>
    <p>During our review of your seller application, our verification team noticed an item that needs your attention:</p>
    
    <div style="background: #fef2f2; border: 1.5px solid #fecaca; border-radius: 12px; padding: 16px 20px; margin: 20px 0;">
      <p style="margin: 0; color: #991b1b; font-size: 13px; line-height: 1.5;">
        <strong style="color: #dc2626;">Reason:</strong> ${reason}
      </p>
    </div>

    <p>Please update or re-upload the requested information to resume verification:</p>
    <div style="text-align: center; margin: 26px 0 14px 0;">
      <a href="${uploadLink}" style="display: inline-block; background: #09090b; color: #ffffff !important; font-weight: 600; font-size: 12px; text-decoration: none; padding: 12px 26px; border-radius: 9999px;">
        Update Documents &rarr;
      </a>
    </div>

    <p style="margin-top: 20px;">Once updated, our team will immediately pick your application back up. If something isn't clear, simply reply to this email or contact us at <a href="mailto:support@cikka.club" style="color: #09090b; text-decoration: underline; font-weight: 600;">support@cikka.club</a>.</p>
  `;

  return renderCikkaMailLayout({
    subject,
    badge: { text: "SELLER • ACTION REQUIRED", type: "red" },
    headline: "Verification Update Needed",
    bodyHtml,
  });
}

export function buildMissingDocumentHtml(sellerName: string, documentTitle: string, reason: string, uploadLink: string): string {
  const subject = `Action Required: Document Issue (${documentTitle})`;
  const bodyHtml = `
    <p>Hi <strong style="color: #0f172a;">${sellerName}</strong>,</p>
    <p>Our verification team reviewed your submitted documents and noticed an issue with your <strong>${documentTitle}</strong>:</p>
    
    <div style="background: #fffbeb; border: 1px solid #fde68a; border-radius: 12px; padding: 16px 20px; margin: 20px 0;">
      <p style="margin: 0 0 6px 0; font-size: 13px; color: #18181b;"><strong style="color: #09090b;">Document:</strong> ${documentTitle}</p>
      <p style="margin: 0; font-size: 13px; color: #b45309;"><strong style="color: #dc2626;">Reason:</strong> ${reason}</p>
    </div>

    <p>Please re-upload a clear and valid copy of your ${documentTitle} so we can complete your verification without delay:</p>
    <div style="text-align: center; margin: 26px 0 14px 0;">
      <a href="${uploadLink}" style="display: inline-block; background: #09090b; color: #ffffff !important; font-weight: 600; font-size: 12px; text-decoration: none; padding: 12px 26px; border-radius: 9999px;">
        Re-upload ${documentTitle} &rarr;
      </a>
    </div>

    <p style="margin-top: 20px;">If you have any questions, reach out to us at <a href="mailto:support@cikka.club" style="color: #09090b; text-decoration: underline; font-weight: 600;">support@cikka.club</a>.</p>
  `;

  return renderCikkaMailLayout({
    subject,
    badge: { text: `DOCUMENT RE-SUBMISSION • ${documentTitle.toUpperCase()}`, type: "amber" },
    headline: `Document Update Needed: ${documentTitle}`,
    bodyHtml,
  });
}

export function buildOtpEmailHtml(code: string, purpose: string): string {
  const subject = `Your Cikka Verification Code: ${code}`;
  const bodyHtml = `
    <p style="text-align: center;">Enter the 6-digit verification code below to complete your ${purpose}:</p>
    
    <div style="background: #f4f4f5; border: 1.5px solid #09090b; border-radius: 14px; padding: 20px 24px; margin: 24px auto; letter-spacing: 10px; font-size: 34px; font-weight: 700; color: #09090b; text-align: center; font-family: ui-monospace, Menlo, Monaco, 'Courier New', monospace; max-width: 320px;">
      ${code}
    </div>

    <p style="font-size: 12px; color: #64748b; text-align: center; margin-top: 18px; line-height: 1.5;">
      This verification code expires in <strong>10 minutes</strong>.<br>
      If you did not request this code, you can safely ignore this email.
    </p>
  `;

  return renderCikkaMailLayout({
    subject,
    headline: "Verify Your Email Address",
    bodyHtml,
  });
}

export function buildTeamInviteHtml(inviteeName: string, businessName: string, role: string, otpCode: string, loginUrl: string): string {
  const subject = `You've been invited to join ${businessName} on Cikka`;
  const bodyHtml = `
    <p>Hi <strong style="color: #0f172a;">${inviteeName}</strong>,</p>
    <p>You have been invited to join the seller team at <strong>${businessName}</strong> on Cikka.</p>
    
    <div style="background: #f4f4f5; border: 1px solid #e4e4e7; border-radius: 14px; padding: 18px 20px; margin: 20px 0;">
      <p style="margin: 0 0 8px 0; font-size: 13px; color: #18181b;"><strong>Store:</strong> ${businessName}</p>
      <p style="margin: 0 0 8px 0; font-size: 13px; color: #18181b;"><strong>Assigned Role:</strong> <span style="color: #09090b; font-weight: 700;">${role}</span></p>
      <p style="margin: 0; font-size: 13px; color: #18181b;"><strong>Verification Code:</strong> <span style="color: #09090b; font-weight: 700; font-family: monospace; font-size: 18px; letter-spacing: 2px;">${otpCode}</span></p>
    </div>

    <p>Sign in using your mobile number and the verification code above to access your team dashboard:</p>
    <div style="text-align: center; margin: 26px 0 14px 0;">
      <a href="${loginUrl}" style="display: inline-block; background: #09090b; color: #ffffff !important; font-weight: 600; font-size: 12px; text-decoration: none; padding: 12px 26px; border-radius: 9999px;">
        Sign In to Dashboard &rarr;
      </a>
    </div>

    <p style="margin-top: 20px;">If you have any questions, reach out to us at <a href="mailto:support@cikka.club" style="color: #09090b; text-decoration: underline; font-weight: 600;">support@cikka.club</a>.</p>
  `;

  return renderCikkaMailLayout({
    subject,
    badge: { text: `TEAM INVITATION • ${role.toUpperCase()}`, type: "blue" },
    headline: `Join ${businessName} on Cikka`,
    bodyHtml,
  });
}

/**
 * Flow #1: Email sent when seller completes onboarding form / waitlist signup
 * Trigger: Seller completes Step 6 on Onboarding page
 */
function formatEmailParagraphs(text: string): string {
  const escaped = text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  return escaped
    .split(/\n{2,}/)
    .map((para) => {
      const htmlLines = para.trim().replace(/\n/g, "<br/>");
      return `<p style="margin:0 0 14px 0;color:#1e293b;font-size:14px;line-height:1.65;">${htmlLines}</p>`;
    })
    .join("");
}

export function buildSupportReplyHtml(payload: {
  userName?: string;
  ticketNumber: string;
  subject: string;
  body: string;
}): string {
  const safeName = (payload.userName || "Cikka Member").replace(/[<>&"]/g, "");
  const trimmedBody = payload.body.trim();
  const startsWithGreeting = /^hi\b/i.test(trimmedBody);
  const formattedBody = formatEmailParagraphs(trimmedBody);

  return renderCikkaMailLayout({
    subject: payload.subject,
    badge: { text: `SUPPORT · ${payload.ticketNumber}`, type: "blue" },
    headline: payload.subject,
    ticketNumber: payload.ticketNumber,
    bodyHtml: `
      ${startsWithGreeting ? "" : `<p style="margin:0 0 12px 0;">Hi <strong style="color:#0f172a;">${safeName}</strong>,</p>`}
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:14px;padding:20px 22px;margin:14px 0;">
        ${formattedBody}
      </div>
      <p style="font-size:12px;color:#64748b;margin:12px 0 0 0;">Ticket Reference: <strong style="color:#0f172a;">${payload.ticketNumber}</strong> · Reply directly to <a href="mailto:${SUPPORT_REPLY_TO_EMAIL}" style="color:#2563eb;text-decoration:none;">${SUPPORT_REPLY_TO_EMAIL}</a> or view updates in the Cikka app.</p>
    `,
  });
}

export async function sendSupportReplyEmail(payload: {
  to: string;
  userName?: string;
  ticketNumber: string;
  subject: string;
  body: string;
}) {
  const html = buildSupportReplyHtml(payload);

  return sendResendMail({
    to: payload.to,
    subject: payload.subject,
    html,
    templateName: "support_reply",
    from: SUPPORT_FROM_EMAIL,
    replyTo: SUPPORT_REPLY_TO_EMAIL,
  });
}

export function buildSupportAutoAckHtml(payload: {
  ticketNumber: string;
  topicTitle: string;
  subject: string;
  body: string;
}): string {
  const safeTopic = payload.topicTitle.replace(/[<>&"]/g, "");
  const formattedBody = formatEmailParagraphs(payload.body.trim());

  return renderCikkaMailLayout({
    subject: payload.subject,
    badge: { text: `TICKET RECEIVED · ${payload.ticketNumber}`, type: "blue" },
    headline: `We've received your support request`,
    ticketNumber: payload.ticketNumber,
    bodyHtml: `
      <div style="margin:0 0 16px 0;padding:12px 16px;background:#f1f5f9;border-radius:10px;border:1px solid #e2e8f0;">
        <table width="100%" cellpadding="0" cellspacing="0" border="0" style="font-size:12.5px;color:#475569;">
          <tr>
            <td style="padding:2px 0;"><strong>Ticket ID:</strong> <span style="color:#0f172a;font-family:monospace;">${payload.ticketNumber}</span></td>
            <td align="right" style="padding:2px 0;"><strong>Topic:</strong> <span style="color:#0f172a;">${safeTopic}</span></td>
          </tr>
        </table>
      </div>
      <div style="background:#ffffff;border:1px solid #e2e8f0;border-radius:14px;padding:20px 22px;margin:12px 0;">
        ${formattedBody}
      </div>
      <p style="font-size:12px;color:#64748b;margin:14px 0 0 0;">Our support team is reviewing your request and will update you within 24 hours.</p>
    `,
  });
}

export async function sendSupportAutoAckEmail(payload: {
  to: string;
  userName?: string;
  ticketNumber: string;
  topicTitle: string;
  subject: string;
  body: string;
}) {
  const html = buildSupportAutoAckHtml(payload);

  return sendResendMail({
    to: payload.to,
    subject: payload.subject,
    html,
    templateName: "support_auto_ack",
    from: SUPPORT_FROM_EMAIL,
    replyTo: SUPPORT_REPLY_TO_EMAIL,
  });
}

export function buildSupportTeamInviteHtml(payload: {
  to: string;
  name: string;
  role: string;
  password: string;
  loginUrl?: string;
  isReset?: boolean;
  /** Optional re-branding so other internal portals (e.g. KYC Ops) reuse this template. */
  brand?: {
    brandName: string;
    productName: string;
    subject?: string;
    headline?: string;
    subline?: string;
    statementHtml?: string;
    note?: string;
  };
}): { subject: string; html: string } {
  const b = payload.brand;
  const brandName = b?.brandName || "Cikka Support";
  const productName = b?.productName || "Cikka Support CRM";
  const safeName = (payload.name || "Team Member").replace(/[<>&"]/g, "");
  const safeRole = payload.role.replace(/_/g, " ");
  const safeUrl = payload.loginUrl || process.env.SUPPORT_CRM_URL || "https://c1lkas7mtkt.cikka.club/login";
  const subject = b?.subject ? b.subject : payload.isReset
    ? "Your Cikka Support CRM password was reset"
    : "You've been invited to Cikka Support CRM";

  const headline = b?.headline ? b.headline : payload.isReset
    ? "Your Support CRM<br/>credentials updated"
    : "Welcome to Cikka<br/>Support CRM";
  const subline = b?.subline ? b.subline : payload.isReset
    ? "Your login password was updated by an administrator. Use the details below to sign in."
    : "Tickets remember. Teams collaborate. Resolutions execute in one place.";

  const html = `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${subject}</title>
  <link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700&display=swap" rel="stylesheet" />
</head>
<body style="margin:0;padding:0;background-color:#f4f4f5;font-family:'Plus Jakarta Sans',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#09090b;-webkit-font-smoothing:antialiased;">
  <table width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f4f4f5;padding:32px 14px;">
    <tr>
      <td align="center">
        <table width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:620px;background-color:#ffffff;border-radius:16px;overflow:hidden;box-shadow:0 20px 50px rgba(9,9,11,0.08);">
          <!-- Top Bar -->
          <tr>
            <td style="padding:20px 28px 16px 28px;border-bottom:1px solid #f4f4f5;">
              <table width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td align="left" valign="middle">
                    <table cellpadding="0" cellspacing="0" border="0">
                      <tr>
                        <td valign="middle" style="padding-right:8px;">
                          <img src="${CIKKA_LOGO_URL}" alt="Cikka" width="24" height="24" style="display:block;width:24px;height:24px;object-fit:contain;border-radius:6px;border:0;" />
                        </td>
                        <td valign="middle">
                          <span style="font-size:15px;font-weight:700;letter-spacing:-0.02em;color:#09090b;">${brandName}</span>
                        </td>
                      </tr>
                    </table>
                  </td>
                  <td align="right" valign="middle">
                    <a href="${safeUrl}" style="font-size:11.5px;font-weight:500;color:#52525b;text-decoration:none;margin-right:12px;">Sign in</a>
                    <a href="${safeUrl}" style="display:inline-block;background-color:#09090b;color:#ffffff;font-size:11.5px;font-weight:600;text-decoration:none;padding:8px 16px;border-radius:9999px;">Open Portal</a>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Hero Heading & Pill CTAs -->
          <tr>
            <td align="center" style="padding:36px 32px 26px 32px;">
              <div style="font-size:11px;font-weight:500;color:#52525b;margin-bottom:14px;">
                &#9679; ${productName} &middot; ${safeRole}
              </div>
              <h1 style="margin:0 0 12px 0;font-size:34px;line-height:1.12;font-weight:600;letter-spacing:-0.035em;color:#09090b;">
                ${headline}
              </h1>
              <p style="margin:0 0 24px 0;font-size:13px;line-height:1.5;color:#52525b;max-width:420px;">
                ${subline}
              </p>
              <table cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td style="padding-right:8px;">
                    <a href="${safeUrl}" style="display:inline-block;background-color:#09090b;color:#ffffff;font-size:12px;font-weight:600;text-decoration:none;padding:11px 22px;border-radius:9999px;">Sign In Now</a>
                  </td>
                  <td style="padding-left:8px;">
                    <a href="${safeUrl}" style="display:inline-block;background-color:#ffffff;color:#09090b;border:1px solid #d4d4d8;font-size:12px;font-weight:600;text-decoration:none;padding:10px 22px;border-radius:9999px;">View Portal</a>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Painterly Showcase Card with Floating Credentials Box -->
          <tr>
            <td style="padding:6px 28px 28px 28px;">
              <table width="100%" cellpadding="0" cellspacing="0" border="0" style="border-radius:20px;overflow:hidden;background:linear-gradient(125deg,#134e4a 0%,#2e6f5e 28%,#7aa29c 55%,#93c5fd 78%,#dbeafe 100%);padding:22px 24px 24px 24px;">
                <tr>
                  <td align="left" style="padding-bottom:18px;">
                    <span style="display:inline-block;background-color:rgba(9,9,11,0.42);color:#ffffff;font-size:11px;font-weight:500;padding:5px 11px;border-radius:9999px;">
                      &#10022; ${safeRole}
                    </span>
                  </td>
                </tr>
                <tr>
                  <td align="center">
                    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:410px;background-color:#ffffff;border-radius:16px;padding:18px 20px;box-shadow:0 18px 40px rgba(0,0,0,0.16);">
                      <tr>
                        <td style="padding-bottom:12px;font-size:13px;font-weight:600;color:#09090b;">
                          Hi ${safeName}, here are your login credentials
                        </td>
                      </tr>
                      <tr>
                        <td style="background-color:#f4f4f5;border-radius:10px;padding:10px 12px;font-size:12px;color:#18181b;">
                          <div style="margin-bottom:6px;">
                            <span style="color:#71717a;">Email:</span>
                            <strong style="font-family:'SFMono-Regular',Consolas,monospace;color:#09090b;"> ${payload.to}</strong>
                          </div>
                          <div>
                            <span style="color:#71717a;">Password:</span>
                            <strong style="font-family:'SFMono-Regular',Consolas,monospace;color:#09090b;"> ${payload.password}</strong>
                          </div>
                        </td>
                      </tr>
                      <tr>
                        <td style="padding-top:14px;">
                          <table width="100%" cellpadding="0" cellspacing="0" border="0">
                            <tr>
                              <td align="left" valign="middle" style="font-size:11px;color:#71717a;">
                                Portal: <a href="${safeUrl}" style="color:#09090b;text-decoration:underline;">${safeUrl}</a>
                              </td>
                              <td align="right" valign="middle">
                                <a href="${safeUrl}" style="display:inline-block;background-color:#09090b;color:#ffffff;font-size:11px;font-weight:600;text-decoration:none;padding:7px 14px;border-radius:9999px;">Sign in &rarr;</a>
                              </td>
                            </tr>
                          </table>
                        </td>
                      </tr>
                    </table>
                  </td>
                </tr>
                <tr>
                  <td align="center" style="padding-top:14px;font-size:10.5px;color:#ffffff;">
                    ${b?.note || "Keep these credentials secure and do not share them outside the Cikka team."}
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Editorial Two-Tone Statement -->
          <tr>
            <td align="center" style="padding:18px 36px 28px 36px;">
              <p style="margin:0;font-size:21px;line-height:1.38;font-weight:500;letter-spacing:-0.025em;color:#09090b;max-width:470px;">
                ${b?.statementHtml || 'Cikka Support makes sure every ticket is acknowledged, <span style="color:#a1a1aa;">assigned automatically.</span> Sign in with your email and password <span style="color:#a1a1aa;">to start resolving.</span>'}
              </p>
            </td>
          </tr>

          <!-- Bottom Dark Rounded Pill Bar -->
          <tr>
            <td style="padding:0 28px 30px 28px;">
              <table width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#09090b;border-radius:16px;padding:14px 18px;">
                <tr>
                  <td align="left" valign="middle" style="color:#ffffff;font-size:12px;line-height:1.45;">
                    <strong style="font-weight:600;">Ready to get started, ${safeName}?</strong><br/>
                    <span style="color:#a1a1aa;font-size:11px;">Role: ${safeRole} &middot; ${productName}</span>
                  </td>
                  <td align="right" valign="middle">
                    <a href="${safeUrl}" style="display:inline-block;background-color:#ffffff;color:#09090b;font-size:11.5px;font-weight:600;text-decoration:none;padding:9px 18px;border-radius:9999px;">Get Started</a>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  return { subject, html };
}

/** KYC Operations Portal invite — same template as the Support CRM invite, KYC branding. */
export async function sendKycPortalInviteEmail(payload: { to: string; name: string; role: string; password: string; loginUrl: string; isReset?: boolean }) {
  const { subject, html } = buildSupportTeamInviteHtml({
    ...payload,
    brand: {
      brandName: "Cikka KYC",
      productName: "Cikka KYC Operations",
      subject: payload.isReset ? "Your Cikka KYC Portal password was reset" : "You've been invited to the Cikka KYC Portal",
      headline: payload.isReset ? "Your KYC Portal<br/>credentials updated" : "Welcome to Cikka<br/>KYC Operations",
      subline: payload.isReset
        ? "An administrator reset your password. Sign in below; you'll confirm with your authenticator app."
        : "Review PAN submissions, export TRACES batches and reconcile results in one secure place.",
      statementHtml:
        'Sign in with the email and temporary password below, <span style="color:#a1a1aa;">then scan the QR code with Google Authenticator or any authenticator app.</span> Every sign-in after that needs a 6-digit code <span style="color:#a1a1aa;">from that app.</span>',
      note: "Temporary password. Keep it private; access to this portal is audited.",
    },
  });
  return sendResendMail({ to: payload.to, subject, html, templateName: "kyc_portal_invite" });
}

export async function sendSupportTeamInviteEmail(payload: {
  to: string;
  name: string;
  role: string;
  password: string;
  loginUrl?: string;
  isReset?: boolean;
}) {
  const { subject, html } = buildSupportTeamInviteHtml(payload);

  return sendResendMail({
    to: payload.to,
    subject,
    html,
    templateName: "support_team_invite",
    from: SUPPORT_FROM_EMAIL,
    replyTo: SUPPORT_REPLY_TO_EMAIL,
  });
}

export async function sendSellerWaitlistEmail(payload: SendEmailPayload) {
  const sellerName = payload.sellerName?.trim() || "Partner";
  const subject = "We've received your seller application";
  const html = buildWaitlistReviewHtml(sellerName);

  return sendResendMail({
    to: payload.to,
    subject,
    html,
    templateName: "waitlist_review",
  });
}

/**
 * Flow #2: Email sent when Admin approves seller in Admin Seller Dashboard
 * Trigger: Admin clicks "Approve & Verify Seller"
 */
export async function sendSellerWelcomeEmail(payload: SendEmailPayload) {
  const sellerName = payload.sellerName?.trim() || "Partner";
  const actionUrl = payload.actionUrl || (payload.token ? `${DEFAULT_PORTAL_URL}/merchant-agreement?token=${payload.token}` : `${DEFAULT_PORTAL_URL}/merchant-agreement`);
  const subject = `Welcome to Cikka, ${sellerName} — Review & Sign Merchant Agreement`;
  const html = buildSellerWelcomeHtml(sellerName, actionUrl);

  return sendResendMail({
    to: payload.to,
    subject,
    html,
    templateName: "seller_welcome",
  });
}

/**
 * Flow #3: Email sent when seller verification hits a snag or requires re-submission
 * Trigger: Admin clicks "Reject Application" button
 */
export async function sendSellerRejectionEmail(payload: SendRejectionEmailPayload) {
  const sellerName = payload.sellerName?.trim() || "Partner";
  const reason = payload.reason?.trim() || "Document verification details required updating";
  const uploadLink = payload.uploadLink || `${DEFAULT_PORTAL_URL}/onboarding`;
  const subject = "Action Required: Update your Cikka seller verification details";
  const html = buildSellerRejectionHtml(sellerName, reason, uploadLink);

  return sendResendMail({
    to: payload.to,
    subject,
    html,
    templateName: "seller_rejection",
  });
}

/**
 * Flow #4: Missing or invalid document notification
 * Trigger: Admin flags a specific document in admin review
 */
export async function sendMissingDocumentEmail(payload: SendMissingDocPayload) {
  const sellerName = payload.sellerName?.trim() || "Partner";
  const uploadLink = payload.uploadLink || `${DEFAULT_PORTAL_URL}/onboarding`;
  const subject = `Action Required: Document Issue (${payload.documentTitle})`;
  const html = buildMissingDocumentHtml(sellerName, payload.documentTitle, payload.reason, uploadLink);

  return sendResendMail({
    to: payload.to,
    subject,
    html,
    templateName: "missing_document",
  });
}

/**
 * Flow #5: Branded Auth Email OTP Verification
 * Trigger: Seller signup email verification, customer email verification, or password reset
 */
export async function sendOtpEmail(payload: SendOtpPayload) {
  const code = payload.code;
  const purpose = payload.purpose || "account verification";
  const subject = `Your Cikka Verification Code: ${code}`;
  const html = buildOtpEmailHtml(code, purpose);

  return sendResendMail({
    to: payload.to,
    subject,
    html,
    templateName: "otp_verification",
  });
}

/**
 * Flow #6: Team member invitation
 * Trigger: Seller invites team member with role
 */
export async function sendTeamInviteEmail(payload: SendTeamInvitePayload) {
  const loginUrl = payload.loginUrl || `${DEFAULT_PORTAL_URL}/login`;
  const subject = `You've been invited to join ${payload.businessName} on Cikka`;
  const html = buildTeamInviteHtml(payload.inviteeName, payload.businessName, payload.role, payload.otpCode, loginUrl);

  return sendResendMail({
    to: payload.to,
    subject,
    html,
    templateName: "team_invite",
  });
}

/**
 * Return sample preview HTML for all templates to support Admin Dashboard preview
 */
export function getTemplatePreview(templateKey: string): { subject: string; html: string } {
  switch (templateKey) {
    case "waitlist_review":
      return {
        subject: "We've received your seller application",
        html: buildWaitlistReviewHtml("Vintvate Fashion"),
      };

    case "seller_welcome":
      return {
        subject: "Welcome to Cikka, Vintvate — Review & Sign Merchant Agreement",
        html: buildSellerWelcomeHtml("Vintvate"),
      };

    case "seller_rejection":
      return {
        subject: "Action Required: Update your Cikka seller verification details",
        html: buildSellerRejectionHtml(
          "Vintvate Fashion",
          "Certificate of Incorporation scan was illegible.",
          `${DEFAULT_PORTAL_URL}/onboarding`
        ),
      };

    case "missing_document":
      return {
        subject: "Action Required: Document Issue (GST Certificate)",
        html: buildMissingDocumentHtml(
          "Vintvate Fashion",
          "GST Certificate",
          "Document copy was blurred. Please provide an original clear PDF scan.",
          `${DEFAULT_PORTAL_URL}/onboarding`
        ),
      };

    case "otp_verification":
      return {
        subject: "Your Cikka Verification Code: 451836",
        html: buildOtpEmailHtml("451836", "account verification"),
      };

    case "team_invite":
      return {
        subject: "You've been invited to join Vintvate on Cikka",
        html: buildTeamInviteHtml(
          "Alex Rivera",
          "Vintvate",
          "Executive",
          "381920",
          `${DEFAULT_PORTAL_URL}/login`
        ),
      };

    case "support_team_invite":
      return buildSupportTeamInviteHtml({
        to: "agent@cikka.club",
        name: "Aarav Sharma",
        role: "SUPPORT_AGENT",
        password: "Cikka@9f4c21a0",
        loginUrl: "https://c1lkas7mtkt.cikka.club/login",
      });

    case "support_auto_ack":
      return {
        subject: "Update on your Gift Card issue (#SPT-0412260001)",
        html: buildSupportAutoAckHtml({
          ticketNumber: "#SPT-0412260001",
          topicTitle: "Gift Card Code Not Working",
          subject: "Update on your Gift Card issue (#SPT-0412260001)",
          body: "Hi Aarav,\n\nThanks for reaching out to us (Ticket ID: #SPT-0412260001). We're sorry to hear you're experiencing issues with your gift card code.\n\nWe are currently checking the status with our partner brand. Please share your Order ID and code details if you haven't already so we can investigate. We will provide an update within 24 hours.\n\nWarm regards,\nTeam Cikka",
        }),
      };

    case "support_reply":
      return {
        subject: "Regarding your voucher order (#SPT-0412260001)",
        html: buildSupportReplyHtml({
          userName: "Aarav",
          ticketNumber: "#SPT-0412260001",
          subject: "Regarding your voucher order (#SPT-0412260001)",
          body: "Hi Aarav,\n\nThank you for getting in touch (Ticket ID: #SPT-0412260001). We are glad to let you know your issue has been marked resolved.\n\nWarm regards,\nTeam Cikka",
        }),
      };

    default:
      return {
        subject: "Cikka Notification",
        html: renderCikkaMailLayout({
          subject: "Cikka Notification",
          badge: { text: "NOTIFICATION", type: "purple" },
          headline: "Cikka Platform Update",
          bodyHtml: "<p>Sample Cikka notification email content.</p>",
        }),
      };
  }
}

export const EMAIL_PREVIEW_CATALOG = [
  { key: "support_team_invite", label: "Support Team Invite & Credentials" },
  { key: "support_auto_ack", label: "Support Ticket Auto-Reply" },
  { key: "support_reply", label: "Support Agent Reply" },
  { key: "waitlist_review", label: "Seller Waitlist Review" },
  { key: "seller_welcome", label: "Seller Welcome & Agreement" },
  { key: "seller_rejection", label: "Seller Rejection Notice" },
  { key: "missing_document", label: "Seller Missing Document" },
  { key: "otp_verification", label: "OTP Verification" },
  { key: "team_invite", label: "Seller Team Invite" },
];
