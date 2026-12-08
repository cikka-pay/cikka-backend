/**
 * Application-level encryption for sensitive KYC / financial fields (FIN-050).
 *
 * - AES-256-GCM, random 96-bit IV per value, auth tag verified on read.
 * - Strings are stored as  "enc:v1:<iv>:<tag>:<ciphertext>"  (base64url parts).
 * - Json values are stored as a string "enc:j1:..." holding the encrypted JSON text.
 * - Reads are backward compatible: values without the prefix (legacy plaintext rows)
 *   are returned unchanged, so existing data keeps working until it is re-saved or
 *   migrated with scripts/encrypt-existing-kyc.ts.
 *
 * Key: FIELD_ENCRYPTION_KEY = base64 of 32 random bytes
 *   (generate: node -e "console.log(require('crypto').randomBytes(32).toString('base64'))")
 * Production refuses to start without it. Outside production, a missing key disables
 * encryption (plaintext passthrough) with a warning.
 */
import crypto from "crypto";

const STR_PREFIX = "enc:v1:";
const JSON_PREFIX = "enc:j1:";

let cachedKey: Buffer | null | undefined;

function loadKey(): Buffer | null {
  if (cachedKey !== undefined) return cachedKey;
  const raw = process.env.FIELD_ENCRYPTION_KEY || "";
  if (!raw) {
    if (process.env.NODE_ENV === "production") {
      throw new Error(
        "FIELD_ENCRYPTION_KEY is required in production (base64 of 32 random bytes) to encrypt KYC fields."
      );
    }
    console.warn("[fieldEncryption] FIELD_ENCRYPTION_KEY not set — sensitive fields are stored in plaintext (non-production only).");
    cachedKey = null;
    return cachedKey;
  }
  const key = Buffer.from(raw, "base64");
  if (key.length !== 32) {
    throw new Error("FIELD_ENCRYPTION_KEY must be base64 of exactly 32 bytes.");
  }
  cachedKey = key;
  return cachedKey;
}

/** Call once at boot so production fails fast instead of on first KYC write. */
export function assertFieldEncryptionConfigured(): void {
  loadKey();
}

function seal(plain: string, prefix: string): string {
  const key = loadKey();
  if (!key) return plain;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${prefix}${iv.toString("base64url")}:${tag.toString("base64url")}:${ct.toString("base64url")}`;
}

function open(sealed: string, prefix: string): string {
  const key = loadKey();
  if (!key) throw new Error("Encrypted field found but FIELD_ENCRYPTION_KEY is not configured");
  const [ivB, tagB, ctB] = sealed.slice(prefix.length).split(":");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivB, "base64url"));
  decipher.setAuthTag(Buffer.from(tagB, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(ctB, "base64url")), decipher.final()]).toString("utf8");
}

export function isEncrypted(value: unknown): boolean {
  return typeof value === "string" && (value.startsWith(STR_PREFIX) || value.startsWith(JSON_PREFIX));
}

export function encryptString(value: string): string {
  if (!value || isEncrypted(value)) return value;
  return seal(value, STR_PREFIX);
}

export function encryptJson(value: unknown): unknown {
  if (value === null || value === undefined || isEncrypted(value)) return value;
  const key = loadKey();
  if (!key) return value;
  return seal(JSON.stringify(value), JSON_PREFIX);
}

/** Decrypt a single value if it carries an encryption prefix; otherwise return as-is. */
export function decryptValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  if (value.startsWith(STR_PREFIX)) return open(value, STR_PREFIX);
  if (value.startsWith(JSON_PREFIX)) return JSON.parse(open(value, JSON_PREFIX));
  return value;
}

/** Recursively decrypt every encrypted string inside a query result (handles includes). */
export function decryptDeep<T>(input: T, seen = new WeakSet<object>()): T {
  if (input === null || input === undefined) return input;
  if (typeof input === "string") return decryptValue(input) as T;
  if (typeof input !== "object") return input;
  if (input instanceof Date || Buffer.isBuffer(input)) return input;
  // Prisma Decimal and other class instances: leave untouched
  const proto = Object.getPrototypeOf(input);
  if (proto !== Object.prototype && proto !== null && !Array.isArray(input)) return input;
  if (seen.has(input as object)) return input;
  seen.add(input as object);
  if (Array.isArray(input)) {
    for (let i = 0; i < input.length; i++) (input as any)[i] = decryptDeep((input as any)[i], seen);
    return input;
  }
  for (const k of Object.keys(input as object)) {
    (input as any)[k] = decryptDeep((input as any)[k], seen);
  }
  return input;
}
