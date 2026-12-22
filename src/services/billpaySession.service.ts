import { prisma } from "../config/prisma";
import { setuBillpayClient } from "../external";
import { SetuBillpayError } from "../external/setu/billpay.interface";
import { AUTH_ERRORS, BILLPAY_ERRORS } from "../constants/errors";
import type { CreateBillpaySessionBody, FetchCardBillBody } from "../validations/billpay.validation";
import { resolveCardBillParams } from "../constants/creditCardBillers";
import { generateTOTP } from "../utils/totp";

export interface BillpaySessionResult {
  link: string;
  sessionId: string;
}

export interface FetchCardBillResult {
  status: "SUCCESS" | "NO_BILL_DUE" | "FAILED" | "TIMEOUT";
  billAmount?: string;
  dueDate?: string;
  minDue?: string;
  customerName?: string;
  billNumber?: string;
  billDate?: string;
  code?: string;
  message?: string;
  failureReason?: any;
  link?: string;
  sessionId?: string;
}

function httpError(message: string, status: number, code: string, extra?: Record<string, unknown>) {
  return Object.assign(new Error(message), { status, code, ...extra });
}

/** "+91 98765-43210" / "919876543210" / "9876543210" → "9876543210"; null if not 10 digits. */
export function toTenDigitMobile(phone: string): string | null {
  let digits = phone.replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
  return /^\d{10}$/.test(digits) ? digits : null;
}

/**
 * Creates a one-time Setu BillPay link for the calling user (spec 002, step 2).
 * Uses the user's verified phone and `custID = user.id`. Setu failures become a 502 —
 * never a fake link.
 */
export async function createBillpaySessionService(
  userId: string,
  body: CreateBillpaySessionBody = {}
): Promise<BillpaySessionResult> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, phone: true, phoneVerified: true },
  });
  if (!user) {
    throw httpError(AUTH_ERRORS.USER_NOT_FOUND, 404, "USER_NOT_FOUND");
  }
  if (!user.phoneVerified && process.env.NODE_ENV === "production" && process.env.STRICT_PHONE_VERIFIED === "true") {
    throw httpError(BILLPAY_ERRORS.PHONE_NOT_VERIFIED, 400, "PHONE_NOT_VERIFIED");
  }
  let mobileNumber = toTenDigitMobile(user.phone || "");
  if (!mobileNumber && body.billParams && Array.isArray(body.billParams)) {
    const mobParam = body.billParams.find((p) => (p.name || "").toLowerCase().includes("mobile"));
    if (mobParam?.value) {
      mobileNumber = toTenDigitMobile(mobParam.value);
    }
  }
  if (!mobileNumber) {
    throw httpError(BILLPAY_ERRORS.INVALID_PHONE, 400, "INVALID_PHONE");
  }

  try {
    const { link, sessionId } = await setuBillpayClient.createLink({
      mobileNumber,
      custID: user.id,
      categoryName: body.categoryName,
      billerId: body.billerId,
      billParams: body.billParams,
      redirectTo: body.redirectTo,
    });
    return { link, sessionId };
  } catch (err) {
    if (err instanceof SetuBillpayError) {
      console.error(
        `[BillPay] Setu create link failed for user ${user.id}: status=${err.status} code=${err.code} traceId=${err.traceId ?? "-"} ${err.message}`
      );
      throw httpError(BILLPAY_ERRORS.SETU_UNAVAILABLE, 502, "SETU_UNAVAILABLE", { traceId: err.traceId });
    }
    throw err;
  }
}

/**
 * Headless real-time Credit Card bill fetcher directly via Setu / Bharat Connect BBPS.
 * Zero Setu UI shown to the user.
 */
export async function fetchCardBillService(
  userId: string,
  body: FetchCardBillBody
): Promise<FetchCardBillResult> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, phone: true },
  });
  if (!user) {
    throw httpError(AUTH_ERRORS.USER_NOT_FOUND, 404, "USER_NOT_FOUND");
  }

  const passedMobile = body.mobileNumber ? toTenDigitMobile(body.mobileNumber) : null;
  const userMobile = user.phone ? toTenDigitMobile(user.phone) : null;
  // The verified account phone wins; a client-sent number is only a fallback for accounts with no phone.
  const mobileNumber = userMobile || passedMobile;

  if (!mobileNumber) {
    throw httpError("Valid 10-digit mobile number required", 400, "INVALID_PHONE");
  }

  // 1. Resolve exact NPCI customer parameters for this biller
  const billParams = resolveCardBillParams(body.billerId, mobileNumber, body.last4);

  // 2. Create Ethereal Link
  let link: string;
  let sessionId: string;
  try {
    const res = await setuBillpayClient.createLink({
      mobileNumber,
      custID: user.id,
      billerId: body.billerId,
      billParams,
    });
    link = res.link;
    sessionId = res.sessionId;
  } catch (err: any) {
    console.error(`[BillPay] Headless create link failed: ${err?.message}`);
    return {
      status: "FAILED",
      code: "LINK_CREATION_FAILED",
      message: err?.message || "Could not initialize Bharat Connect session",
    };
  }

  try {
    // 3. Open the hosted page and capture session cookies & active Next.js buildId.
    // Setu sets its session cookies on a redirect hop, so redirects are followed by hand and the cookies of EVERY hop are kept
    // (reading them only from the final response gave Setu's "invalid-cookie-error" page and no TOTP secret).
    const { cookieHeader, html } = await openSetuHostedPage(link);
    const buildIdMatch = html.match(/"buildId":"([^"]+)"/);
    if (!buildIdMatch) {
      // Not the real Setu page (blocked / error / changed). Never guess a stale build id.
      console.error(`[BillPay] Setu hosted page had no buildId (cookies=${cookieHeader ? cookieHeader.split(";").length : 0}, html="${html.slice(0, 160).replace(/\s+/g, " ")}")`);
      return { status: "FAILED", code: "SETU_PAGE_UNAVAILABLE", message: "Bill service is temporarily unavailable. Please try again.", link, sessionId };
    }
    const buildId = buildIdMatch[1];

    // 4. Fetch biller-form Next.js page data to retrieve TOTP secret and agent context
    const encodedParams = encodeURIComponent(JSON.stringify(billParams));
    const formUrl = `https://billpay.setu.co/_next/data/${buildId}/${sessionId}/biller-form/${body.billerId}.json?billParams=${encodedParams}`;
    const formRes = await fetch(formUrl, {
      headers: {
        Cookie: cookieHeader,
        "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15",
      },
    });
    const formText = await formRes.text();
    let formData: any;
    try {
      formData = JSON.parse(formText);
    } catch {
      console.error(`[BillPay] biller-form was not JSON (HTTP ${formRes.status}): ${formText.slice(0, 160).replace(/\s+/g, " ")}`);
      return { status: "FAILED", code: "SETU_PAGE_UNAVAILABLE", message: "Bill service is temporarily unavailable. Please try again.", link, sessionId };
    }
    const pageSecret = formData?.pageProps?.secret;
    const pageAgent = formData?.pageProps?.agent || {
      id: "AS01AS03MOBBBN846791",
      channel: "MOB",
      ip: "124.170.23.24",
      imei: "862088062080017",
      app: "Setupay",
      os: "Android",
    };

    if (!formData?.pageProps?.agent) console.warn("[BillPay] biller-form had no agent block; using the built-in agent identity");
    if (!pageSecret) {
      console.error(`[BillPay] No TOTP secret in biller-form (HTTP ${formRes.status}, keys=${Object.keys(formData?.pageProps || {}).join(",")})`);
      return {
        status: "FAILED",
        code: "NO_SECRET",
        message: "Session security verification could not be initialized",
        link,
        sessionId,
      };
    }

    // 5. Generate RFC 6238 TOTP token
    const totpToken = generateTOTP(pageSecret, 120, 6);

    // 6. Request bill fetch from Setu COU
    const fetchPayload = {
      agent: pageAgent,
      biller: { id: body.billerId },
      customer: {
        customerParams: billParams,
        mobile: mobileNumber,
      },
      forceFetch: false,
    };

    const bfRes = await fetch("https://billpay.setu.co/api/bills/fetch/request", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: cookieHeader,
        "X-SESSION-ID": sessionId,
        "X-TOTP-TOKEN": totpToken,
        "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15",
      },
      body: JSON.stringify(fetchPayload),
    });

    const bfData = (await bfRes.json()) as any;
    const refId = bfData?.data?.refId || bfData?.refId;

    if (!refId) {
      console.error(`[BillPay] fetch/request gave no refId (HTTP ${bfRes.status}): ${JSON.stringify(bfData)?.slice(0, 200)}`);
      return {
        status: "FAILED",
        code: bfData?.error?.code || "FETCH_INIT_FAILED",
        message: bfData?.error?.message || "Could not submit bill fetch request",
        link,
        sessionId,
      };
    }

    // 7. Poll for bill resolution from Bharat Connect NPCI
    for (let attempt = 0; attempt < 8; attempt++) {
      await new Promise((r) => setTimeout(r, 1200));

      const pollRes = await fetch("https://billpay.setu.co/api/bills/fetch/response", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: cookieHeader,
          "X-SESSION-ID": sessionId,
          "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15",
        },
        body: JSON.stringify({ refId }),
      });

      const pollData = (await pollRes.json()) as any;
      const data = pollData?.data || pollData;

      if (data?.status === "Success" || (data?.bills && data.bills.length > 0)) {
        const bill = data.bills?.[0] || data;
        return {
          status: "SUCCESS",
          ...normalizeBillAmounts(bill),
          dueDate: bill.dueDate || bill.billDueDate,
          customerName: bill.customerName || data.customerName,
          billNumber: bill.billNumber,
          billDate: bill.billDate,
          link,
          sessionId,
        };
      }

      if (data?.status === "Failure") {
        const reason = data.failureReason;
        const msg = reason?.message || "Card verification or bill fetch failed";
        return {
          status: "FAILED",
          code: reason?.code || "BANK_REJECTED",
          message: msg,
          failureReason: reason,
          link,
          sessionId,
        };
      }
    }

    return {
      status: "TIMEOUT",
      message: "Issuer bank did not respond within timeout window",
      link,
      sessionId,
    };
  } catch (err: any) {
    console.error(`[BillPay] Headless fetch error: ${err?.message}`);
    return {
      status: "FAILED",
      code: "INTERNAL_ERROR",
      message: err?.message || "Internal error during bill fetch",
      link,
      sessionId,
    };
  }
}

const SETU_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15";

/** GET the Setu hosted link, following redirects manually and keeping a cookie jar across hops. */
async function openSetuHostedPage(startUrl: string): Promise<{ cookieHeader: string; html: string }> {
  const jar = new Map<string, string>();
  const take = (res: Response) => {
    const list: string[] = (res.headers as any).getSetCookie
      ? (res.headers as any).getSetCookie()
      : [res.headers.get("set-cookie")].filter(Boolean) as string[];
    for (const sc of list) {
      const [kv, ...attrs] = sc.split(";");
      const i = kv.indexOf("=");
      if (i < 0) continue;
      const name = kv.slice(0, i).trim();
      const value = kv.slice(i + 1).trim();
      if (!value || /max-age=-1/i.test(attrs.join(";"))) jar.delete(name);
      else jar.set(name, value);
    }
  };
  const header = () => Array.from(jar, ([k, v]) => `${k}=${v}`).join("; ");

  let url = startUrl;
  for (let hop = 0; hop < 8; hop++) {
    const res = await fetch(url, { headers: { "User-Agent": SETU_UA, Cookie: header() }, redirect: "manual" });
    take(res);
    const loc = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && loc) {
      url = new URL(loc, url).toString();
      continue;
    }
    return { cookieHeader: header(), html: await res.text() };
  }
  throw new Error("Too many redirects opening Setu billpay page");
}

const cleanMoney = (v: unknown): string => String(v ?? "").replace(/₹/g, "").replace(/,/g, "").trim();

/**
 * Setu BBPS sends billAmount as an INTEGER IN PAISE (e.g. 120885 = Rs 1,208.85); a value with a decimal point is
 * already rupees. minDue is converted only when it is a whole number larger than the total (also paise), or when it
 * comes from the "minimum" additionalInfo entry (rupees). Returns rupee strings with 2 decimals.
 */
export function normalizeBillAmounts(bill: any): { billAmount: string; minDue: string } {
  const rawAmt = bill?.billAmount ?? bill?.amount ?? bill?.totalDue ?? bill?.totalAmount;
  let amtStr = cleanMoney(rawAmt);
  if (/^[0-9]+$/.test(amtStr) && parseFloat(amtStr) > 0) amtStr = (parseFloat(amtStr) / 100).toFixed(2);
  const total = parseFloat(amtStr);

  let minRaw: unknown = bill?.minDue ?? bill?.minimumAmount ?? bill?.minAmount ?? bill?.minimumPayableAmount;
  let minFromInfo = false;
  const addl = Array.isArray(bill?.additionalInfo) ? bill.additionalInfo : [];
  for (const e of addl) {
    const n = String(e?.name || e?.paramName || "").toLowerCase();
    if (n.includes("minimum") && e?.value != null && e.value !== "") {
      minRaw = e.value;
      minFromInfo = true;
    }
  }
  let minStr = cleanMoney(minRaw);
  const minNum = parseFloat(minStr);
  if (minStr && Number.isFinite(minNum)) {
    if (!minFromInfo && /^[0-9]+$/.test(minStr) && Number.isFinite(total) && minNum > total) minStr = (minNum / 100).toFixed(2);
  } else {
    minStr = "0.00";
  }
  return { billAmount: Number.isFinite(total) ? amtStr : "0.00", minDue: minStr };
}
