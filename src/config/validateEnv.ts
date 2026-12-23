import { config } from "./env";

/**
 * Production start-up check. A missing key used to show up only when the first customer hit the
 * feature (payment fails, OTP never arrives, tokens signed with a default secret). Now the server
 * refuses to start and names every problem at once (names only, never values).
 * Outside production this only prints warnings, so local development is unchanged.
 */
const PLACEHOLDER = /^(dev_|changeme|change_me|secret$|test|example|your[_-]|xxx|todo|cikka_super_secret|cikka_staging)/i;

function missing(name: string): boolean {
  return !(process.env[name] || "").trim();
}

export function validateEnvironment(): void {
  // Cloud Run sets K_SERVICE. A deployed service that is not in production mode would run with dev bypasses.
  if (process.env.K_SERVICE && process.env.NODE_ENV !== "production") {
    console.error(`\n[env] Refusing to start: running on Cloud Run (K_SERVICE=${process.env.K_SERVICE}) but NODE_ENV is "${process.env.NODE_ENV ?? ""}", not "production".\n`);
    process.exit(1);
  }
  const errors: string[] = [];
  const warnings: string[] = [];

  const requireVar = (name: string, why: string) => {
    if (missing(name)) errors.push(`${name} is not set (${why})`);
  };
  const requireSecret = (name: string, why: string) => {
    const v = (process.env[name] || "").trim();
    if (!v) errors.push(`${name} is not set (${why})`);
    else if (v.length < 32) errors.push(`${name} is too short: use at least 32 random characters (${why})`);
    else if (PLACEHOLDER.test(v)) errors.push(`${name} looks like a placeholder/default value (${why})`);
  };

  requireVar("DATABASE_URL", "database connection");
  requireSecret("JWT_SECRET", "signs every login token and admin token");
  for (const name of ["JWT_SELLER_SECRET", "JWT_USER_SECRET", "JWT_CUSTOMER_SECRET"]) {
    const v = (process.env[name] || "").trim();
    if (v && (v.length < 32 || PLACEHOLDER.test(v))) errors.push(`${name} is set but weak (min 32 chars, no placeholder)`);
  }
  if (process.env.EXTERNAL_SERVICES_MODE !== "real") {
    errors.push('EXTERNAL_SERVICES_MODE must be "real" in production (otherwise SMS/payments run as stubs)');
  }
  requireVar("FIELD_ENCRYPTION_KEY", "encrypts sensitive stored fields (base64 of 32 random bytes)");
  requireVar("RAZORPAY_KEY_ID", "payments");
  requireVar("RAZORPAY_KEY_SECRET", "payments");
  requireVar("MSG91_AUTH_KEY", "login OTP SMS");
  requireVar("MSG91_TEMPLATE_ID", "login OTP SMS");
  requireVar("CORS_ORIGIN", "allowed browser origins");
  requireVar("RAZORPAY_WEBHOOK_SECRET", "verifies Razorpay webhooks (payout / refund / settlement events)");
  if (missing("MSG91_TEMPLATE_ID_DELETE_ACCOUNT")) warnings.push("MSG91_TEMPLATE_ID_DELETE_ACCOUNT is not set: the cikka.club/delete-account OTP SMS cannot be sent until it is");

  if (!(process.env.SHOPIFY_API_KEY && process.env.SHOPIFY_API_SECRET && (process.env.SHOPIFY_APP_URL || process.env.API_PUBLIC_URL))) warnings.push("SHOPIFY_API_KEY / SHOPIFY_API_SECRET / SHOPIFY_APP_URL are not set (the Shopify store link is unavailable)");
  // (Razorpay webhook secret is required above.)
  // Not a boot blocker while Razorpay is not live: the webhook handler rejects every call without it (safe),
  // and payment fulfilment does not depend on webhooks (verify-payment + the reconcile sweep). Must be set,
  // and the webhook created in Razorpay, before real money flows: see FLAGS.final.local.md (F-103).
  if (process.env.REVIEWER_LOGIN_ENABLED === "true") warnings.push("REVIEWER_LOGIN_ENABLED is on: the store-review account can log in with a fixed OTP. Turn it off once the review is approved");
  if (!process.env.HUBBLE_APP_SECRET && !process.env.HUBBLE_SECRET) warnings.push("HUBBLE_APP_SECRET is not set (vouchers will use a staging secret)");
  if (missing("RESEND_API_KEY")) warnings.push("RESEND_API_KEY is not set (email will not be sent)");
  if (missing("META_WHATSAPP_APP_SECRET") && missing("WHATSAPP_APP_SECRET")) warnings.push("WhatsApp app secret is not set (webhook signatures cannot be verified)");
  if (missing("SHIPWAY_WEBHOOK_TOKEN")) warnings.push("SHIPWAY_WEBHOOK_TOKEN is not set");
  if (process.env.JWT_SELLER_SECRET && process.env.JWT_SELLER_SECRET === process.env.JWT_SECRET) {
    warnings.push("JWT_SELLER_SECRET equals JWT_SECRET (use separate secrets)");
  }

  if (!config.isProduction) {
    if (errors.length) console.warn(`[env] (non-production) would fail in production:\n  - ${errors.join("\n  - ")}`);
    return;
  }

  warnings.forEach((w) => console.warn(`[env] warning: ${w}`));
  if (errors.length) {
    console.error(`\n[env] Refusing to start in production. Fix these environment variables:\n  - ${errors.join("\n  - ")}\n`);
    process.exit(1);
  }
  console.log("[env] production environment validated");
}
