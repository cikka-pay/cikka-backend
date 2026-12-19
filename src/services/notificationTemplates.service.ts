import { prisma } from "../config/prisma";

/**
 * System notification templates that the app already sends.
 *
 * Defaults live here (the source code still builds the default text at each call site, so nothing
 * changes until an admin customises a template). An admin override is stored in `notification_templates`
 * and applied centrally by `createUserNotificationSafely` via the call site's `templateKey` + `vars`.
 */

export type NotificationCategory = "orders" | "bills" | "rewards" | "deals" | "system";

export interface TemplateVariable {
  name: string;
  sample: string;
}

export interface CatalogEntry {
  key: string;
  name: string;
  description: string;
  category: NotificationCategory;
  defaultTitle: string;
  defaultBody: string;
  variables: TemplateVariable[];
  screen: string | null;
  actionLabel: string | null;
}

const v = (name: string, sample: string): TemplateVariable => ({ name, sample });

export const TEMPLATE_CATALOG: CatalogEntry[] = [
  // ── Orders ──────────────────────────────────────────────
  {
    key: "ORDER_PACKED", name: "Order packed", category: "orders",
    description: "Seller marks the order as packed.",
    defaultTitle: "Order Packed · {{product}}", defaultBody: "Your item has been packed{{courierPhrase}}.",
    variables: [v("product", "Linen Shirt"), v("courierPhrase", " and assigned to Delhivery")],
    screen: "orders", actionLabel: "Track Order",
  },
  {
    key: "ORDER_SHIPPED", name: "Order dispatched", category: "orders",
    description: "Order status moves to Shipped.",
    defaultTitle: "Order Dispatched · {{product}}", defaultBody: "{{trackingPhrase}}Tap to track live delivery progress.",
    variables: [v("product", "Linen Shirt"), v("trackingPhrase", "Tracking AWB 1234567890 via Delhivery. ")],
    screen: "orders", actionLabel: "Track Order",
  },
  {
    key: "ORDER_OUT_FOR_DELIVERY", name: "Out for delivery", category: "orders",
    description: "Courier is out for delivery.",
    defaultTitle: "Out for Delivery · {{product}}", defaultBody: "Your package is out for delivery today.",
    variables: [v("product", "Linen Shirt")],
    screen: "orders", actionLabel: "Track Order",
  },
  {
    key: "ORDER_DELIVERED", name: "Order delivered", category: "orders",
    description: "Order is delivered.",
    defaultTitle: "Order Delivered · {{product}}", defaultBody: "Your Cikka Mall delivery is complete. Tap to view your order.",
    variables: [v("product", "Linen Shirt")],
    screen: "orders", actionLabel: "Track Order",
  },
  {
    key: "ORDER_CANCELLED_STATUS", name: "Order cancelled (status update)", category: "orders",
    description: "Order status is changed to Cancelled.",
    defaultTitle: "Order Cancelled · {{product}}", defaultBody: "This order was cancelled. Tap to review order & refund details.",
    variables: [v("product", "Linen Shirt")],
    screen: "orders", actionLabel: "Track Order",
  },
  {
    key: "ORDER_CANCELLED_BY_SELLER", name: "Order cancelled by seller", category: "orders",
    description: "Seller cancels an order.",
    defaultTitle: "Order cancelled by seller", defaultBody: "Order #{{orderNumber}} was cancelled by the seller. Your full refund is on its way.",
    variables: [v("orderNumber", "CK-10482")],
    screen: "orders", actionLabel: "View Orders",
  },
  {
    key: "ORDER_CANCELLED_BY_BUYER", name: "Order cancelled by buyer", category: "orders",
    description: "Buyer cancels before dispatch; refund summary follows.",
    defaultTitle: "Order cancelled", defaultBody: "Order #{{orderNumber}} is cancelled. {{refundSummary}}",
    variables: [v("orderNumber", "CK-10482"), v("refundSummary", "₹499 will reach your original payment method in 2 to 4 business days.")],
    screen: "orders", actionLabel: "View Orders",
  },
  {
    key: "ORDER_SLA_CANCELLED", name: "Order auto-cancelled (seller missed SLA)", category: "orders",
    description: "Seller did not dispatch in time.",
    defaultTitle: "Order cancelled: seller didn't ship in time",
    defaultBody: "Order #{{orderNumber}} was cancelled because the seller didn't dispatch it in time. Your full refund is on its way.",
    variables: [v("orderNumber", "CK-10482")],
    screen: "orders", actionLabel: "View Orders",
  },
  {
    key: "ORDER_IN_TRANSIT", name: "Order in transit", category: "orders",
    description: "Courier picked up the shipment.",
    defaultTitle: "Order In Transit · {{product}}", defaultBody: "Dispatched via {{courier}}. Tracking AWB: {{awb}}.",
    variables: [v("product", "Linen Shirt"), v("courier", "Delhivery"), v("awb", "1234567890")],
    screen: "orders", actionLabel: "Track Order",
  },
  {
    key: "ORDER_MISSED_DELIVERY", name: "Delivery attempt missed", category: "orders",
    description: "Courier could not deliver.",
    defaultTitle: "We missed you", defaultBody: "The courier couldn't deliver order #{{orderNumber}} ({{reason}}). They'll try again.",
    variables: [v("orderNumber", "CK-10482"), v("reason", "customer not available")],
    screen: "orders", actionLabel: "Track Order",
  },
  {
    key: "ORDER_ADDRESS_CHANGED", name: "Delivery address updated", category: "orders",
    description: "Buyer changes the delivery address.",
    defaultTitle: "Delivery address updated", defaultBody: "Your order{{plural}} will be delivered to {{city}} - {{pincode}}.",
    variables: [v("plural", ""), v("city", "Mumbai"), v("pincode", "400001")],
    screen: "orders", actionLabel: "View Order",
  },
  {
    key: "RETURN_REQUESTED", name: "Return requested", category: "orders",
    description: "Buyer raises a return request.",
    defaultTitle: "Return Requested · #{{orderNumber}}",
    defaultBody: "We received your return request for {{product}}. The seller will respond within {{hours}} hours.",
    variables: [v("orderNumber", "CK-10482"), v("product", "Linen Shirt"), v("hours", "48")],
    screen: "orders", actionLabel: "Track Order",
  },
  {
    key: "RETURN_APPROVED", name: "Return approved", category: "orders",
    description: "Return approved by seller/support.",
    defaultTitle: "Return Approved · #{{orderNumber}}",
    defaultBody: "Your return for {{product}} is approved. Reverse pickup is being scheduled; your refund is released once the seller receives the item.",
    variables: [v("orderNumber", "CK-10482"), v("product", "Linen Shirt")],
    screen: "orders", actionLabel: "Track Order",
  },
  {
    key: "RETURN_REJECTED", name: "Return rejected", category: "orders",
    description: "Return request could not be approved.",
    defaultTitle: "Return Update · #{{orderNumber}}", defaultBody: "Your return request for {{product}} could not be approved.",
    variables: [v("orderNumber", "CK-10482"), v("product", "Linen Shirt")],
    screen: "orders", actionLabel: "Track Order",
  },
  {
    key: "RETURN_REFUNDED", name: "Return refund initiated", category: "orders",
    description: "Refund started after a return.",
    defaultTitle: "Refund Processed · #{{orderNumber}}", defaultBody: "₹{{amount}} refund has been initiated to your original payment method.",
    variables: [v("orderNumber", "CK-10482"), v("amount", "1,299")],
    screen: "orders", actionLabel: "Track Order",
  },
  {
    key: "RETURN_ESCALATED", name: "Return escalated to support", category: "orders",
    description: "Seller missed the return SLA.",
    defaultTitle: "Your return is with support · #{{orderNumber}}",
    defaultBody: "The seller hasn't responded to your return request within {{hours}} hours, so we escalated it to Cikka support. We'll update you shortly.",
    variables: [v("orderNumber", "CK-10482"), v("hours", "48")],
    screen: "orders", actionLabel: "Track Order",
  },
  {
    key: "EXCHANGE_CONFIRMED", name: "Exchange confirmed", category: "orders",
    description: "Exchange is approved and scheduled.",
    defaultTitle: "Exchange Confirmed · #{{orderNumber}}", defaultBody: "Your exchange to {{newProduct}} is approved and scheduled.",
    variables: [v("orderNumber", "CK-10482"), v("newProduct", "Linen Shirt (M)")],
    screen: "orders", actionLabel: "Track Order",
  },
  {
    key: "REFUND_RECEIVED_ITEM", name: "Returned item received — refund on the way", category: "orders",
    description: "Returned parcel reached the seller and cash refund was issued.",
    defaultTitle: "Refund Processed · #{{orderNumber}}",
    defaultBody: "We received your returned item. ₹{{amount}} is on its way to your original payment method.",
    variables: [v("orderNumber", "CK-10482"), v("amount", "1,299")],
    screen: "orders", actionLabel: "Track Order",
  },
  // ── Bills (Cikka Pay / BBPS) ─────────────────────────────
  {
    key: "BILL_DUE", name: "Credit card bill due reminder", category: "bills",
    description: "Reminder when a card bill is due within 7 days (or overdue).",
    defaultTitle: "{{cardLabel}}", defaultBody: "{{amount}} {{duePhrase}}{{dueSuffix}}. Tap to settle on time.",
    variables: [v("cardLabel", "HDFC •••• 4242 Due"), v("amount", "₹12,450.00"), v("duePhrase", "is due tomorrow"), v("dueSuffix", " (20 Dec)")],
    screen: "pay", actionLabel: "Pay Bill Now",
  },
  {
    key: "BILL_PAID", name: "Bill paid", category: "bills",
    description: "BBPS payment settled successfully.",
    defaultTitle: "Bill Paid: {{biller}}", defaultBody: "₹{{amount}} payment settled successfully via BBPS.",
    variables: [v("biller", "HDFC Credit Card"), v("amount", "12,450")],
    screen: "payment-history", actionLabel: "View Receipt",
  },
  {
    key: "BILL_FAILED", name: "Bill payment failed", category: "bills",
    description: "BBPS payment failed.",
    defaultTitle: "{{biller}} Payment Failed", defaultBody: "{{failureReason}}",
    variables: [v("biller", "HDFC Credit Card"), v("failureReason", "Payment of ₹12,450 could not be completed. Tap to inspect.")],
    screen: "payment-history", actionLabel: "View Failed Bill",
  },
  {
    key: "BILL_REFUNDED", name: "Bill refunded", category: "bills",
    description: "BBPS payment refunded.",
    defaultTitle: "Bill Refunded: {{biller}}", defaultBody: "₹{{amount}} for {{biller}} has been refunded.",
    variables: [v("biller", "HDFC Credit Card"), v("amount", "12,450")],
    screen: "payment-history", actionLabel: "View Receipt",
  },
  // ── Rewards ──────────────────────────────────────────────
  {
    key: "JOINER_BONUS", name: "Welcome bonus", category: "rewards",
    description: "Profile completion credits the joiner bonus.",
    defaultTitle: "Your welcome bonus is here 🎉",
    defaultBody: "Your profile is complete. ₹{{cashback}} cashback and {{points}} CI Points have been credited, plus a {{multiplier}} boost on your next Cikka Pay or Cikka Mall transaction.",
    variables: [v("cashback", "50"), v("points", "300"), v("multiplier", "2x")],
    screen: "wallet", actionLabel: "View wallet",
  },
  {
    key: "REFERRAL_BONUS", name: "Referral reward", category: "rewards",
    description: "A referred friend completed their first qualifying payment.",
    defaultTitle: "You earned {{points}} CI Points",
    defaultBody: "Your friend completed their first qualifying payment on Cikka. Thanks for spreading the word!",
    variables: [v("points", "300")],
    screen: "wallet", actionLabel: "View Points",
  },
  {
    key: "VOUCHER_READY", name: "Voucher ready", category: "rewards",
    description: "A redeemed voucher is delivered to My Coupons.",
    defaultTitle: "{{brand}} Coupon Ready", defaultBody: "₹{{amount}} {{brand}} voucher added to My Coupons (Never Expires).",
    variables: [v("brand", "Amazon"), v("amount", "500")],
    screen: "my-coupons", actionLabel: "View Coupon",
  },
  // ── Deals ────────────────────────────────────────────────
  {
    key: "CAMPAIGN", name: "Admin campaign (broadcast)", category: "deals",
    description: "Defaults for broadcasts sent from the Campaigns tab. Disable to block all admin campaigns.",
    defaultTitle: "{{title}}", defaultBody: "{{body}}",
    variables: [v("title", "Weekend Fashion Drop"), v("body", "Flat 25% off on curated picks.")],
    screen: "notifications", actionLabel: null,
  },
];

const CATALOG_BY_KEY = new Map(TEMPLATE_CATALOG.map((t) => [t.key, t]));

export function getCatalogEntry(key: string): CatalogEntry | undefined {
  return CATALOG_BY_KEY.get(key);
}

const VAR_RE = /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g;

export function extractVariables(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(VAR_RE)) out.add(m[1]);
  return [...out];
}

/** Replace {{name}} with vars[name]. Names with no value are returned in `unresolved` and left intact. */
export function renderTemplate(
  text: string,
  vars: Record<string, string | number | undefined | null>,
): { text: string; unresolved: string[] } {
  const unresolved = new Set<string>();
  const rendered = text.replace(VAR_RE, (_m, name: string) => {
    const val = vars[name];
    if (val === undefined || val === null) {
      unresolved.add(name);
      return `{{${name}}}`;
    }
    return String(val);
  });
  return { text: rendered, unresolved: [...unresolved] };
}

/* ───────────── override cache (templates are read on every notification) ───────────── */

export interface TemplateOverride {
  key: string;
  title: string;
  body: string;
  screen: string | null;
  actionLabel: string | null;
  enabled: boolean;
  updatedBy: string | null;
  updatedAt: Date;
}

const CACHE_TTL_MS = 15_000;
let cache: { at: number; map: Map<string, TemplateOverride> } | null = null;

export function invalidateTemplateCache(): void {
  cache = null;
}

export async function getOverrides(): Promise<Map<string, TemplateOverride>> {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.map;
  const rows = await prisma.notificationTemplate.findMany();
  const map = new Map<string, TemplateOverride>(rows.map((r) => [r.key, r as TemplateOverride]));
  cache = { at: Date.now(), map };
  return map;
}

export interface ResolvedTemplate {
  disabled: boolean;
  title?: string;
  body?: string;
  screen?: string | null;
  actionLabel?: string | null;
}

/**
 * Applies an admin override (if any) for `key`. Returns `{ disabled: false }` with no fields when
 * the template is untouched so the call site's own text is used unchanged. Any field whose template
 * references a variable the call site didn't supply falls back to the call site's text.
 */
export async function resolveTemplate(
  key: string,
  vars: Record<string, string | number | undefined | null>,
): Promise<ResolvedTemplate> {
  let override: TemplateOverride | undefined;
  try {
    override = (await getOverrides()).get(key);
  } catch {
    return { disabled: false };
  }
  if (!override) return { disabled: false };
  if (!override.enabled) return { disabled: true };

  const t = renderTemplate(override.title, vars);
  const b = renderTemplate(override.body, vars);
  return {
    disabled: false,
    title: t.unresolved.length ? undefined : t.text,
    body: b.unresolved.length ? undefined : b.text,
    screen: override.screen,
    actionLabel: override.actionLabel,
  };
}
