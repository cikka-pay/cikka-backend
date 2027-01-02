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

/** Entry delivered through notificationEngine (deep link comes from the event, so no screen/button override). */
const E = (key: string, name: string, category: NotificationCategory, description: string, defaultTitle: string, defaultBody: string, variables: TemplateVariable[]): CatalogEntry => ({
  key, name, category, description, defaultTitle, defaultBody, variables, screen: null, actionLabel: null,
});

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
    key: "ORDER_SLA_CANCELLED", name: "Order auto-cancelled (seller missed SLA)", category: "orders",
    description: "Seller did not dispatch in time.",
    defaultTitle: "Order cancelled: seller didn't ship in time",
    defaultBody: "Order #{{orderNumber}} was cancelled because the seller didn't dispatch it in time. Your full refund is on its way.",
    variables: [v("orderNumber", "CK-10482")],
    screen: "orders", actionLabel: "View Orders",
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
  // ── Engine notifications (notificationEngine.notify) — variables come from the event's `data` ──
  E("BILL_FETCHED", "New bill ready", "bills", "A new card bill cycle was fetched automatically (with the user's consent).", "Your new bill is ready",
    "Your {{bank}} bill of ₹{{amount}} is ready, due {{dueDay}}. Pay it on Cikka Pay and earn rewards.", [v("bank", "HDFC Bank"), v("amount", "12,450"), v("dueDay", "24 Dec")]),
  E("BILL_DUE_T10", "Bill generated (10 days left)", "bills", "Reminder 10 days before the card bill is due.", "Bill generated",
    "Your {{bank}} bill of ₹{{amount}} is generated. Due in 10 days ({{dueDay}})—plan your payment early on Cikka Pay.", [v("bank", "HDFC Bank"), v("amount", "12,450"), v("dueDay", "24 Dec")]),
  E("BILL_DUE_T7", "Bill due in 7 days", "bills", "Reminder 7 days before due date.", "7 days left",
    "7 days left for your {{bank}} bill (₹{{amount}}). Pay early on Cikka Pay to lock in your cashback & CI Points.", [v("bank", "HDFC Bank"), v("amount", "12,450"), v("dueDay", "24 Dec")]),
  E("BILL_DUE_T3", "Bill due in 3 days", "bills", "Reminder 3 days before due date.", "3 days left",
    "Only 3 days left for {{bank}} (₹{{amount}})! Clear your bill today to keep your Bill-Pay Streak alive.", [v("bank", "HDFC Bank"), v("amount", "12,450"), v("dueDay", "24 Dec")]),
  E("BILL_DUE_T1", "Bill due tomorrow", "bills", "Reminder the day before the due date.", "Last date is tomorrow",
    "🚨 Tomorrow is the last date for {{bank}} (₹{{amount}})! Pay via UPI in 10 seconds to avoid late fees & credit score impact.", [v("bank", "HDFC Bank"), v("amount", "12,450"), v("dueDay", "24 Dec")]),
  E("BILL_DUE_T0", "Bill due today", "bills", "Reminders on the due date (morning and evening).", "Due today",
    "⏰ DUE TODAY: Your {{bank}} bill of ₹{{amount}} expires tonight! Pay now on Cikka Pay before penalty charges hit.", [v("bank", "HDFC Bank"), v("amount", "12,450"), v("dueDay", "24 Dec")]),
  E("GOLDEN_HOUR_START", "Golden Hour started", "bills", "Boosted-rewards window opens for the primary card.", "Golden Hour is LIVE",
    "⚡ Golden Hour is LIVE for {{bank}}! You have 18 hours to pay your ₹{{amount}} bill and earn up to {{multiplier}}x CI Points + extra cashback.", [v("bank", "HDFC Bank"), v("amount", "12,450"), v("multiplier", "2")]),
  E("GOLDEN_HOUR_END", "Golden Hour ending", "bills", "Two hours before the Golden Hour boost ends.", "Golden Hour ending soon",
    "⏳ Only 2 hours left! Your 18-hour Golden Hour Boost for {{bank}} expires soon—pay ₹{{amount}} now before the {{multiplier}}x multiplier resets.", [v("bank", "HDFC Bank"), v("amount", "12,450"), v("multiplier", "2")]),
  E("BILL_PAID", "Payment successful", "bills", "A bill payment succeeded (shows rewards earned).", "Payment successful",
    "✅ Paid ₹{{amount}} to {{biller}}!{{rewardsLine}}", [v("amount", "12,450"), v("biller", "HDFC Credit Card"), v("rewardsLine", " ₹50 cashback + 120 CI Points have been added to your Rewards Wallet. Tap to view or withdraw anytime.")]),
  E("BRIDGE_PAY_TO_MALL", "Rewards wallet boosted (Pay → Mall)", "deals", "Sent 10 minutes after a bill payment to bring the user to Cikka Mall.", "Rewards Wallet boosted",
    "Your Rewards Wallet just got boosted! Use your CI Points & cashback on Cikka Mall.", []),
  E("NUDGE_ZERO_FETCH", "Quick recharge nudge", "bills", "Nudge for users who haven't recharged recently.", "Quick recharge",
    "Instant 1-tap recharge! Top up your {{biller}} FASTag / Mobile on Cikka Pay—zero waiting, instant cashback + CI Points.", [v("biller", "Mobile")]),
  E("NUDGE_STREAK", "Protect your bill streak", "bills", "Nudge before the month ends for users with a streak.", "Protect your streak",
    "🔥 Don't break your streak! Pay your {{bank}} bill on Cikka Pay this month to unlock your Streak Multiplier rewards.", [v("bank", "HDFC Bank")]),
  E("ORDER_PLACED", "Mall order placed", "orders", "Mall order confirmed after payment.", "Order placed",
    "🛍️ Order #{{orderNumber}} placed! {{rewardsLine}}", [v("orderNumber", "CK-10482"), v("rewardsLine", "You earned ₹40 cashback + 90 CI Points—saved directly in your Rewards Wallet.")]),
  E("ORDER_CCART_CONFIRMED", "Order confirmed (paid with CI Points)", "orders", "Order paid using CI Points.", "Order confirmed",
    "🛍️ Order #{{orderNumber}} confirmed using {{points}} CI Points! Track your delivery inside Orders.", [v("orderNumber", "CK-10482"), v("points", "1,200")]),
  E("ORDER_SHIPPED", "Order shipped", "orders", "Courier picked the order up.", "Order shipped",
    "📦 Shipped! Your Cikka Mall order #{{orderNumber}} ({{product}}) is on the way.", [v("orderNumber", "CK-10482"), v("product", "Linen Shirt")]),
  E("ORDER_OFD", "Out for delivery", "orders", "Courier is out for delivery.", "Arriving today",
    "🚚 Arriving today! Keep your delivery OTP ready for Order #{{orderNumber}}.", [v("orderNumber", "CK-10482")]),
  E("ORDER_DELIVERED", "Order delivered", "orders", "Order delivered.", "Order delivered",
    "✅ Order #{{orderNumber}} delivered. Enjoy!", [v("orderNumber", "CK-10482")]),
  E("ORDER_RATING_ASK", "Rate your order", "orders", "Sent 24 hours after delivery.", "Rate your order",
    "Delivered! Share your rating for {{product}} on Cikka Mall.", [v("product", "Linen Shirt")]),
  E("ORDER_CANCELLED", "Order cancelled", "orders", "Order cancelled (buyer, seller or system).", "Order cancelled",
    "↩️ Order #{{orderNumber}} cancelled. Your refund has been initiated.", [v("orderNumber", "CK-10482")]),
  E("ORDER_RETURN_APPROVED", "Return approved", "orders", "Return approved; pickup scheduled.", "Return approved",
    "✅ Return approved for Order #{{orderNumber}}! Shipway pickup is scheduled.", [v("orderNumber", "CK-10482")]),
  E("ORDER_RETURN_DECLINED", "Return declined", "orders", "Return request declined.", "Return declined",
    "❌ Return request for Order #{{orderNumber}} was declined: {{reason}}.", [v("orderNumber", "CK-10482"), v("reason", "it is not eligible under the return policy")]),
  E("WALLET_WELCOME_BONUS", "Welcome bonus unlocked", "rewards", "Profile completion credits the joiner bonus.", "Welcome Bonus Unlocked",
    "🎉 Welcome Bonus Unlocked! ₹50 Cashback + 300 CI Points are now in your Main Account, plus an Up to 2X boost on your next transaction.", []),
  E("WALLET_REFERRAL_HELD", "Referral reward on hold", "rewards", "A friend's payment qualified; points are held.", "Referral update",
    "🎁 {{friend}} completed a qualifying payment! {{points}} CI Points added to your Rewards Wallet (on hold until settled).", [v("friend", "Aarav"), v("points", "300")]),
  E("WALLET_REFERRAL_UNLOCKED", "Referral reward unlocked", "rewards", "Held referral points released.", "Referral update",
    "🔓 {{points}} CI Points from your referral are now unlocked and ready to redeem!", [v("points", "300")]),
  E("WALLET_REFERRAL_REVERSED", "Referral reward reversed", "rewards", "Referral points reversed (order cancelled/returned).", "Referral update",
    "↩️ Your {{points}} referral CI Points were reversed as your friend's order was cancelled or returned.", [v("points", "300")]),
  E("WALLET_VOUCHER_UNLOCKED", "Voucher unlocked", "rewards", "A redeemed voucher is live in the wallet.", "Voucher unlocked",
    "🎟️ Voucher Unlocked! Your ₹{{value}} {{brand}} voucher is live in your Rewards Wallet.", [v("value", "500"), v("brand", "Amazon")]),
  E("WALLET_VOUCHER_EXPIRING", "Voucher expiring", "rewards", "Voucher expires within 48 hours.", "Voucher expiring",
    "⏳ Expiring in 48 hrs: Redeem your ₹{{value}} {{brand}} voucher before it expires.", [v("value", "500"), v("brand", "Amazon")]),
  E("PROMO_DROP", "Product drop (promo)", "deals", "Admin 'Just dropped' broadcast.", "Just dropped",
    "🔥 Just Dropped on Cikka Mall: {{brand}} {{product}} is live! Use your Main Account cashback for an instant discount.", [v("brand", "Aeraa"), v("product", "Linen Co-ord Set")]),
  E("PROMO_EVENT", "Mall event (promo)", "deals", "Admin event broadcast.", "{{name}}",
    "⚡ {{name}} is LIVE on Cikka Mall! Earn extra CI Points & cashback on every order today.", [v("name", "Weekend Fashion Fest")]),
  // ── Rewards Store (sent from the dashboard's Rewards Store page) ──
  {
    key: "REWARD_UNLOCK_PAY", name: "Reward unlock · Cikka Pay", category: "deals",
    description: "Rewards Store message: Cikka Pay.",
    defaultTitle: "🎁 A reward is waiting for you", defaultBody: "Pay with Cikka Pay and unlock your {{reward}}. One payment is all it takes to get started!",
    variables: [v("reward", "₹100 Amazon voucher")], screen: "pay", actionLabel: null,
  },
  {
    key: "REWARD_UNLOCK_MALL", name: "Reward unlock · Cikka Mall", category: "deals",
    description: "Rewards Store message: Cikka Mall.",
    defaultTitle: "🛍️ Shop it. Unlock it.", defaultBody: "Your {{reward}} is waiting at Cikka Mall. Pick something you love and make it yours.",
    variables: [v("reward", "₹100 Amazon voucher")], screen: "mall", actionLabel: null,
  },
  {
    key: "REWARD_UNLOCK_ANY", name: "Reward unlock · Pay or Mall", category: "deals",
    description: "Rewards Store message: Pay or Mall.",
    defaultTitle: "✨ Your next reward is one step away", defaultBody: "Pay with Cikka Pay or shop on Cikka Mall to unlock your {{reward}}.",
    variables: [v("reward", "₹100 Amazon voucher")], screen: "rewards", actionLabel: null,
  },
  {
    key: "REWARD_UNLOCK_BILL", name: "Reward unlock · Bill day", category: "deals",
    description: "Rewards Store message: Bill day.",
    defaultTitle: "💡 Bill due? Make it rewarding", defaultBody: "Pay your bill on Cikka Pay and unlock {{reward}}. Same bill, a little extra joy.",
    variables: [v("reward", "₹100 Amazon voucher")], screen: "pay", actionLabel: null,
  },
  {
    key: "REWARD_UNLOCK_WEEKEND", name: "Reward unlock · Weekend treat", category: "deals",
    description: "Rewards Store message: Weekend treat.",
    defaultTitle: "🎉 Weekend treat unlocked soon", defaultBody: "Make your weekend sweeter: pay or shop on Cikka and unlock your {{reward}}.",
    variables: [v("reward", "₹100 Amazon voucher")], screen: "rewards", actionLabel: null,
  },
  {
    key: "REWARD_UNLOCK_FIRST", name: "Reward unlock · First payment", category: "deals",
    description: "Rewards Store message: First payment.",
    defaultTitle: "🚀 Make your first move", defaultBody: "Complete your first Cikka Pay payment and unlock your {{reward}}.",
    variables: [v("reward", "₹100 Amazon voucher")], screen: "pay", actionLabel: null,
  },
  {
    key: "REWARD_UNLOCK_COMEBACK", name: "Reward unlock · We miss you", category: "deals",
    description: "Rewards Store message: We miss you.",
    defaultTitle: "👋 We saved something for you", defaultBody: "Come back to Cikka! Pay or shop once to unlock your {{reward}}.",
    variables: [v("reward", "₹100 Amazon voucher")], screen: "rewards", actionLabel: null,
  },
  {
    key: "REWARD_UNLOCK_FESTIVE", name: "Reward unlock · Festive gift", category: "deals",
    description: "Rewards Store message: Festive gift.",
    defaultTitle: "🪔 Festive gifting starts here", defaultBody: "Celebrate with Cikka. Pay or shop and unlock your {{reward}}.",
    variables: [v("reward", "₹100 Amazon voucher")], screen: "rewards", actionLabel: null,
  },
  // ── Ready-made messages listed on the dashboard's Mall Ads and Bills pages ──
  {
    key: "MALL_MSG_NEW", name: "Mall message · New arrivals", category: "deals",
    description: "Ready-made mall message.",
    defaultTitle: "🆕 Fresh drops on Cikka Mall", defaultBody: "New styles have just landed. Take a look and find your next favourite.",
    variables: [], screen: "mall", actionLabel: null,
  },
  {
    key: "MALL_MSG_PICKS", name: "Mall message · Handpicked", category: "deals",
    description: "Ready-made mall message.",
    defaultTitle: "🛍️ Picked for you", defaultBody: "We think you'll like these. Browse the latest picks on Cikka Mall.",
    variables: [], screen: "mall", actionLabel: null,
  },
  {
    key: "MALL_MSG_WEEKEND", name: "Mall message · Weekend shopping", category: "deals",
    description: "Ready-made mall message.",
    defaultTitle: "🎉 Your weekend cart is calling", defaultBody: "Take a break and shop something nice on Cikka Mall this weekend.",
    variables: [], screen: "mall", actionLabel: null,
  },
  {
    key: "MALL_MSG_POINTS", name: "Mall message · Earn CI Points", category: "deals",
    description: "Ready-made mall message.",
    defaultTitle: "💎 Shop and earn CI Points", defaultBody: "Every order on Cikka Mall earns you CI Points. Treat yourself today.",
    variables: [], screen: "mall", actionLabel: null,
  },
  {
    key: "MALL_MSG_CART", name: "Mall message · Finish your order", category: "deals",
    description: "Ready-made mall message.",
    defaultTitle: "👀 Still thinking it over?", defaultBody: "The things you liked are on Cikka Mall. Come back and make them yours.",
    variables: [], screen: "mall", actionLabel: null,
  },
  {
    key: "PAY_MSG_BILLS", name: "Pay message · Pay your bills", category: "deals",
    description: "Ready-made pay message.",
    defaultTitle: "💡 Bills sorted in a few taps", defaultBody: "Pay your card and utility bills on Cikka Pay and earn rewards.",
    variables: [], screen: "pay", actionLabel: null,
  },
  {
    key: "PAY_MSG_CARD", name: "Pay message · Card bill", category: "deals",
    description: "Ready-made pay message.",
    defaultTitle: "💳 Card bill on your mind?", defaultBody: "Pay your credit card bill on Cikka Pay and get it off your list.",
    variables: [], screen: "pay", actionLabel: null,
  },
  {
    key: "PAY_MSG_DUE", name: "Pay message · Beat the due date", category: "deals",
    description: "Ready-made pay message.",
    defaultTitle: "⏰ Stay ahead of your due date", defaultBody: "Check your bills on Cikka Pay and pay them before they are due.",
    variables: [], screen: "pay", actionLabel: null,
  },
  {
    key: "PAY_MSG_REWARDS", name: "Pay message · Pay and earn", category: "deals",
    description: "Ready-made pay message.",
    defaultTitle: "🎁 Make every payment count", defaultBody: "Pay with Cikka Pay and earn rewards on eligible bill payments.",
    variables: [], screen: "pay", actionLabel: null,
  },
  {
    key: "PAY_MSG_MONTH", name: "Pay message · Monthly bills", category: "deals",
    description: "Ready-made pay message.",
    defaultTitle: "📅 New month, fresh start", defaultBody: "Clear this month's bills on Cikka Pay, all in one place.",
    variables: [], screen: "pay", actionLabel: null,
  },
  // ── Deals ────────────────────────────────────────────────
  {
    key: "PROMO_CAMPAIGN", name: "Admin campaign (broadcast)", category: "deals",
    description: "Defaults for broadcasts sent from the Campaigns tab. Disable to block all admin campaigns.",
    defaultTitle: "{{campaignTitle}}", defaultBody: "{{campaignBody}}",
    variables: [v("campaignTitle", "Weekend Fashion Drop"), v("campaignBody", "Flat 25% off on curated picks.")],
    screen: "mall", actionLabel: null,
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
