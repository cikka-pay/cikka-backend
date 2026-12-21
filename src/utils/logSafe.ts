/**
 * Helpers that keep personal data out of server logs.
 * Use maskPhoneForLog() when a log line needs to identify a number, and redactPii() on anything that
 * may contain user input (error messages, stacks, upstream API responses).
 */

/** "+919876543210" -> "+91******3210". Never returns more than the last 4 digits. */
export function maskPhoneForLog(phone: unknown): string {
  const s = String(phone ?? "").trim();
  const digits = s.replace(/\D/g, "");
  if (digits.length < 6) return "***";
  const prefix = s.startsWith("+") ? `+${digits.slice(0, digits.length - 10 > 0 ? digits.length - 10 : 0)}` : "";
  return `${prefix}******${digits.slice(-4)}`;
}

const PATTERNS: Array<[RegExp, string]> = [
  [/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[jwt]"], // JWTs
  [/\b[A-Z]{5}[0-9]{4}[A-Z]\b/g, "[pan]"], // PAN
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]"],
  [/(?:\+?91[\s-]?)?[6-9]\d{9}\b/g, "[phone]"], // Indian mobile numbers
  [/\b\d{12,19}\b/g, "[number]"], // Aadhaar / card-length digit runs
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[token]"],
];

export function redactPii(text: unknown): string {
  let out = typeof text === "string" ? text : String(text ?? "");
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep);
  return out;
}

/** A log-safe view of an error: name, code, redacted message and a redacted, trimmed stack. No request/response bodies. */
export function safeErrorSummary(err: unknown): Record<string, unknown> {
  const e = err as any;
  return {
    name: e?.name,
    code: e?.code,
    status: e?.status ?? e?.statusCode,
    message: redactPii(e?.message),
    stack: e?.stack ? redactPii(String(e.stack).split("\n").slice(0, 8).join("\n")) : undefined,
  };
}
