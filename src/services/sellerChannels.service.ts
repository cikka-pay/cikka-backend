import { prisma } from "../config/prisma";
import { config } from "../config/env";
import { renderCikkaMailLayout, sendResendMail } from "../utils/resend";

/** Seller's WhatsApp switch (Settings > Notifications). On if unset or unreadable, so an order alert is never lost. */
export async function sellerWantsWhatsapp(sellerId: string): Promise<boolean> {
  try {
    const s = await prisma.sellerSettings.findUnique({ where: { sellerId }, select: { notifyWhatsapp: true } });
    return s?.notifyWhatsapp ?? true;
  } catch {
    return true;
  }
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Email copy of a seller dashboard notification, when the seller has Email Notifications on. */
export async function emailSellerNotification(n: { sellerId?: string; title?: string; body?: string; metadata?: any }): Promise<void> {
  if (process.env.NODE_ENV === "test" || !process.env.RESEND_API_KEY?.trim()) return;
  // skipEmail: the sender already emailed the seller (or chose not to).
  if (!n?.sellerId || !n.title || n.metadata?.skipEmail) return;

  const seller = await prisma.seller.findUnique({
    where: { id: n.sellerId },
    select: { email: true, settings: { select: { notifyEmail: true } }, onboarding: { select: { signatoryEmail: true } } },
  });
  if (!seller || seller.settings?.notifyEmail === false) return;
  const to = seller.onboarding?.signatoryEmail || seller.email;
  if (!to) return;

  await sendResendMail({
    to,
    subject: n.title,
    templateName: "seller-notification",
    html: renderCikkaMailLayout({
      subject: escapeHtml(n.title),
      headline: escapeHtml(n.title),
      badge: { text: "SELLER UPDATE" },
      bodyHtml: `<p>${escapeHtml(n.body || "")}</p><p><a class="btn" href="${config.sellerPortalUrl}/dashboard/notifications">Open Seller Dashboard</a></p>`,
    }),
  });
}
