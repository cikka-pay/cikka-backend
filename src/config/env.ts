import dotenv from "dotenv";

dotenv.config();

const NODE_ENV = process.env.NODE_ENV || "development";
const EXTERNAL_SERVICES_MODE = process.env.EXTERNAL_SERVICES_MODE || "stub";

export const config = {
  env: NODE_ENV,
  isProduction: NODE_ENV === "production",
  isDevelopment: NODE_ENV === "development" || (NODE_ENV as string) === "dev",
  isTest: NODE_ENV === "test",

  port: parseInt(process.env.PORT || "4000", 10),
  corsOrigin: process.env.CORS_ORIGIN || "http://localhost:5173",
  sellerPortalUrl: (process.env.SELLER_PORTAL_URL || process.env.FRONTEND_URL || "https://seller.cikka.club").replace(/\/+$/, ""),

  // Auth secrets
  jwtSecret: process.env.JWT_SECRET || "dev_secret",
  jwtSellerSecret: process.env.JWT_SELLER_SECRET || process.env.JWT_SECRET || "dev_seller_secret",
  jwtUserSecret: process.env.JWT_USER_SECRET || process.env.JWT_CUSTOMER_SECRET || process.env.JWT_SECRET || "dev_user_secret",
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || "7d",

  // External service modes
  externalServicesMode: EXTERNAL_SERVICES_MODE,
  isRealExternalServices: EXTERNAL_SERVICES_MODE === "real",

  // Setu BillPay pre-built screens (spec 002). Hosts: sandbox https://sandbox-coudc.setu.co,
  // QA https://qa-coudc.setu.co, prod https://coudc.setu.co.
  setuBillpayBaseUrl: (
    process.env.SETU_BILLPAY_BASE_URL ||
    process.env.SETU_PROD_BASE_URL ||
    (process.env.SETU_ENVIRONMENT === "production" ? "https://coudc.setu.co" : "https://sandbox-coudc.setu.co")
  ).replace(/\/+$/, ""),
  setuBillpayClientId:
    process.env.SETU_BILLPAY_CLIENT_ID ||
    process.env.SETU_PROD_CLIENT_ID ||
    process.env.SETU_UAT_CLIENT_ID,
  setuBillpaySecret:
    process.env.SETU_BILLPAY_SECRET ||
    process.env.SETU_PROD_CLIENT_SECRET ||
    process.env.SETU_UAT_CLIENT_SECRET,
  setuBillpayPartnerId:
    process.env.SETU_BILLPAY_PARTNER_ID ||
    process.env.SETU_PROD_PARTNER_ID,
  setuBillpayOrgId:
    process.env.SETU_BILLPAY_ORG_ID ||
    process.env.SETU_PROD_ORG_ID,
  setuBillpayWebhookApiKey: process.env.SETU_BILLPAY_WEBHOOK_API_KEY,

  // InstantPay Identity & Verification Config
  instantpayBaseUrl: process.env.INSTANTPAY_BASE_URL || "https://sandbox.instantpay.in/v1",
  instantpayClientId: process.env.INSTANTPAY_CLIENT_ID,
  instantpayClientSecret: process.env.INSTANTPAY_CLIENT_SECRET,
  instantpayAuthSecret: process.env.INSTANTPAY_AUTH_SECRET,
  instantpayEndpointIp: process.env.INSTANTPAY_ENDPOINT_IP || "127.0.0.1",
  instantpayEncryptionKey: process.env.INSTANTPAY_ENCRYPTION_KEY,

  // MSG91 SMS OTP credentials
  msg91AuthKey: process.env.MSG91_AUTH_KEY,
  msg91TemplateId: process.env.MSG91_TEMPLATE_ID,

  // Meta WhatsApp Cloud API (Graph API v21.0)
  metaWhatsappToken: process.env.META_WHATSAPP_TOKEN || process.env.WHATSAPP_TOKEN || "",
  metaWhatsappPhoneNumberId: process.env.META_WHATSAPP_PHONE_NUMBER_ID || process.env.WHATSAPP_PHONE_NUMBER_ID || "",
  metaWhatsappWabaId: process.env.META_WHATSAPP_WABA_ID || process.env.WHATSAPP_WABA_ID || "",
  metaWhatsappVerifyToken: process.env.META_WHATSAPP_VERIFY_TOKEN || process.env.WHATSAPP_VERIFY_TOKEN || "",
  // Meta App Secret — used to verify the X-Hub-Signature-256 header on inbound webhooks
  metaWhatsappAppSecret: process.env.META_WHATSAPP_APP_SECRET || process.env.WHATSAPP_APP_SECRET || "",
  metaWhatsappTemplateOrder: process.env.META_WHATSAPP_TEMPLATE_ORDER || "cikka_seller_new_order_alert",
  metaWhatsappTemplateReturn: process.env.META_WHATSAPP_TEMPLATE_RETURN || "cikka_seller_return_request",
  metaWhatsappTemplateExchange: process.env.META_WHATSAPP_TEMPLATE_EXCHANGE || "cikka_seller_exchange_request",

  // Razorpay Gateway & Route Config
  razorpayKeyId: process.env.RAZORPAY_KEY_ID,
  razorpayKeySecret: process.env.RAZORPAY_KEY_SECRET,
  // C-Cart seller payout: DIRECT_TRANSFER = POST /v1/transfers funded from Cikka's Razorpay balance;
  // anything else (default MANUAL) records PENDING_TRANSFER + alert and never moves money automatically.
  ccartPayoutMode: (process.env.CCART_PAYOUT_MODE || "MANUAL").trim().toUpperCase() === "DIRECT_TRANSFER" ? "DIRECT_TRANSFER" : "MANUAL",
  ccartPayoutMaxAttempts: parseInt(process.env.CCART_PAYOUT_MAX_ATTEMPTS || "6", 10),
  ccartPayoutBackoffMinutes: parseInt(process.env.CCART_PAYOUT_BACKOFF_MINUTES || "15", 10),
  // Assumed Razorpay Route per-transfer fee (percent of amount) used only for the cost ledger estimate.
  ccartRouteFeePercent: parseFloat(process.env.CCART_ROUTE_FEE_PERCENT || "0.25"),
  // No fallback: webhooks are rejected when unset. The old hard-coded default is in git
  // history and must be treated as compromised — rotate it in the Razorpay dashboard.
  razorpayWebhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET || "",

  // Shipway Experience API Config
  shipwayUsername: process.env.SHIPWAY_USERNAME,
  shipwayLicenseKey: process.env.SHIPWAY_LICENSE_KEY,
  shipwayMockMode:
    process.env.SHIPWAY_MOCK_MODE === "true" ||
    (process.env.SHIPWAY_MOCK_MODE !== "false" && (process.env.EXTERNAL_SERVICES_MODE === "stub" || process.env.SHIPWAY_MOCK === "true")),

  // Google Cloud Storage
  gcsProjectId: process.env.GCS_PROJECT_ID,
  gcsBucketName: process.env.GCS_BUCKET_NAME || "cikka-uploads-dev",
  gcsKeyFile: process.env.GCS_KEY_FILE,
  gcsSignedUrlExpiry: parseInt(process.env.GCS_SIGNED_URL_EXPIRY || "3600", 10),

  // Resend Email Service Config
  resendApiKey: process.env.RESEND_API_KEY || "",
  resendFromEmail: process.env.RESEND_FROM_EMAIL || "noreply@cikka.club",

  // Public base URL of this API — used to build absolute file URLs (GET /api/files/<key>)
  publicBaseUrl: (
    process.env.PUBLIC_BASE_URL ||
    (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : "")
  ).replace(/\/+$/, ""),

  // File storage provider: "gcs" (Google Cloud Storage), "railway" (S3-compatible bucket) or "local" (dev / tests).
  // Defaults to "railway" once bucket credentials are present. "s3" is accepted as an alias.
  storageProvider: (() => {
    const p = (process.env.STORAGE_PROVIDER || (process.env.GCS_BUCKET_NAME ? "gcs" : process.env.S3_BUCKET || process.env.BUCKET ? "railway" : "local")).toLowerCase();
    return p === "s3" ? "railway" : p;
  })(),

  // Railway Bucket (S3 API). The unprefixed names are the ones Railway's bucket
  // "Credentials" preset injects (BUCKET, ACCESS_KEY_ID, ...).
  s3Endpoint: process.env.S3_ENDPOINT || process.env.ENDPOINT,
  s3Region: process.env.S3_REGION || process.env.REGION || "auto",
  s3Bucket: process.env.S3_BUCKET || process.env.BUCKET,
  s3AccessKeyId: process.env.S3_ACCESS_KEY_ID || process.env.ACCESS_KEY_ID,
  s3SecretAccessKey: process.env.S3_SECRET_ACCESS_KEY || process.env.SECRET_ACCESS_KEY,
  s3ForcePathStyle: process.env.S3_FORCE_PATH_STYLE === "true",
  s3SignedUrlExpiry: parseInt(process.env.S3_SIGNED_URL_EXPIRY || "3600", 10),

  // Async jobs (pg-boss on the main Postgres — see src/jobs/)
  jobs: {
    // Set to "false" on the API service once workers run in a separate service.
    workersEnabled: process.env.JOBS_WORKERS_ENABLED !== "false",
    // Delay before Mall purchase rewards are credited (0 = immediately).
    // e.g. 864000 (10 days) to credit only after the delivery + T+7 return window.
    rewardCreditDelaySeconds: parseInt(process.env.REWARD_CREDIT_DELAY_SECONDS || "0", 10),
  },
};



// ── Production safety: Shipway must be live and authenticated ──────────────────
// Never crash the whole API over Shipway config (payments, auth, bill pay must stay up). Instead:
//  - mock mode is forced OFF in production (shipments are never faked),
//  - missing credentials make every Shipway call fail loudly (see shipway.service getAuthHeader),
//  - a CRITICAL log line is printed at boot so ops can see what to fix in Cloud Run env vars.
if (config.isProduction) {
  const problems: string[] = [];
  if (config.shipwayMockMode) {
    problems.push("Shipway mock mode was requested (SHIPWAY_MOCK_MODE / SHIPWAY_MOCK / EXTERNAL_SERVICES_MODE=stub); forced OFF");
    config.shipwayMockMode = false;
  }
  if (!config.shipwayUsername || !config.shipwayLicenseKey) {
    problems.push("SHIPWAY_USERNAME / SHIPWAY_LICENSE_KEY missing: packing, tracking, cancellation and returns will fail");
  }
  if (!process.env.SHIPWAY_WEBHOOK_TOKEN) {
    problems.push("SHIPWAY_WEBHOOK_TOKEN missing: Shipway status webhooks will be rejected (503)");
  }
  for (const p of problems) console.error(`[CRITICAL][config] ${p}`);
}
