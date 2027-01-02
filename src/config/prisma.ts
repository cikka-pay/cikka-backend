import { PrismaClient } from "../generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import {
  assertFieldEncryptionConfigured,
  decryptDeep,
  encryptJson,
  encryptString,
} from "../utils/fieldEncryption";

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: Number(process.env.DB_POOL_MAX) || 10,
  connectionTimeoutMillis: 10_000, // fail fast instead of queueing forever when the pool/DB is saturated
  idleTimeoutMillis: 30_000,
  statement_timeout: Number(process.env.DB_STATEMENT_TIMEOUT_MS) || 30_000, // a runaway query cannot hold a connection forever
  idle_in_transaction_session_timeout: 30_000,
});
// An idle client dying (DB restart / network blip) emits 'error' on the pool; unhandled it would crash the process.
pool.on("error", (err) => console.error("[db] idle pool client error:", err.message));
const adapter = new PrismaPg(pool);

// Fail fast in production if the KYC field-encryption key is missing.
assertFieldEncryptionConfigured();

/** Sensitive string columns encrypted at rest wherever they appear in write data. */
const ENCRYPTED_STRING_FIELDS = new Set([
  "panNumber", // SellerOnboarding (legacy User rows too)
  "signatoryPersonalPan", // SellerOnboarding
  "bankAccountNumber", // SellerOnboarding
]);
/** Raw KYC provider payloads (contain PAN / bank data). */
const ENCRYPTED_JSON_FIELDS = new Set(["panData", "bankData", "rawResponse"]);
/** Model-specific columns with generic names. */
const MODEL_STRING_FIELDS: Record<string, Set<string>> = {
  PanVerificationRecord: new Set(["pan"]),
  PanSubmission: new Set(["pan"]),
  KycPortalUser: new Set(["totpSecret"]),
};

const WRITE_OPS = new Set([
  "create",
  "createMany",
  "createManyAndReturn",
  "update",
  "updateMany",
  "updateManyAndReturn",
  "upsert",
]);

function encryptField(key: string, value: any, extra?: Set<string>): any {
  const isStr = ENCRYPTED_STRING_FIELDS.has(key) || Boolean(extra?.has(key));
  if (isStr) {
    if (typeof value === "string") return encryptString(value);
    if (value && typeof value === "object" && typeof value.set === "string") {
      return { ...value, set: encryptString(value.set) };
    }
    return value;
  }
  if (ENCRYPTED_JSON_FIELDS.has(key) && value !== undefined && value !== null) {
    if (typeof value === "object" && "set" in value && Object.keys(value).length === 1) {
      return { set: encryptJson(value.set) };
    }
    return encryptJson(value);
  }
  return undefined; // not a sensitive field
}

/** Walk write data (including nested relation writes) and encrypt sensitive fields. */
function encryptWriteData(data: any, extra?: Set<string>): any {
  if (!data || typeof data !== "object") return data;
  if (Array.isArray(data)) return data.map((d) => encryptWriteData(d, extra));
  const proto = Object.getPrototypeOf(data);
  if (proto !== Object.prototype && proto !== null) return data; // Date, Decimal, Buffer...
  const out: any = {};
  for (const [k, v] of Object.entries(data)) {
    const enc = encryptField(k, v, extra);
    if (enc !== undefined) {
      out[k] = enc;
    } else if (v && typeof v === "object") {
      out[k] = encryptWriteData(v); // nested relation writes: generic field set only
    } else {
      out[k] = v;
    }
  }
  return out;
}

// Single shared Prisma client instance. Import this everywhere instead of
// instantiating `new PrismaClient()` per-file (avoids exhausting DB connections).
// The extension transparently encrypts sensitive KYC fields on write and decrypts
// them on read (legacy plaintext rows are returned unchanged).
export const prisma = new PrismaClient({ adapter }).$extends({
  query: {
    $allModels: {
      async $allOperations({ model, operation, args, query }) {
        const a: any = args;
        if (WRITE_OPS.has(operation) && a) {
          const extra = MODEL_STRING_FIELDS[model as string];
          if (a.data !== undefined) a.data = encryptWriteData(a.data, extra);
          if (a.create !== undefined) a.create = encryptWriteData(a.create, extra);
          if (a.update !== undefined) a.update = encryptWriteData(a.update, extra);
        }
        const result = decryptDeep(await query(args));
        // Every seller dashboard notification also goes out by email if the seller has that channel on.
        if (model === "Notification" && operation === "create") {
          void import("../services/sellerChannels.service")
            .then((m) => m.emailSellerNotification(result as any))
            .catch((e) => console.warn("[SellerChannels] email failed:", e?.message || e));
        }
        return result;
      },
    },
  },
});
