/**
 * Real OTP Service Integration with DLT compliance for India.
 * Supports MSG91, Fast2SMS, and Twilio gateways based on environment configuration.
 */
import type { OtpService, OtpTemplateType } from "./otp.interface";
import { maskPhoneForLog, redactPii } from "../../utils/logSafe";

/**
 * Airtel DLT Registered Templates (Telemarketer: Walkover Web Solutions / MSG91 TM-ID 1302157225275643280)
 */
export const AIRTEL_DLT_TEMPLATES = {
  app_signup: {
    templateName: "Cikka_App_Signup_Otp",
    dltTemplateId: "1077409590010034474",
    header: "CKACLB",
  },
  app_login: {
    templateName: "Cikka_App_Login_Otp",
    dltTemplateId: "107529390010098378",
    header: "CKACLB",
  },
  seller_signup: {
    templateName: "Cikka_Seller_Signup_Otp",
    dltTemplateId: "107303880010137288",
    header: "CKASLR",
  },
  seller_login: {
    templateName: "Cikka_Seller_Login_Otp",
    dltTemplateId: "107286450010325323",
    header: "CKASLR",
  },
  team_invite: {
    templateName: "TeamMember_AdultInvite_Otp",
    dltTemplateId: "1077099760010302811",
    header: "CKASLR",
  },
  // Alternate-number verification (profile page). MSG91 template id comes from MSG91_TEMPLATE_ID_ALT_PHONE.
  alt_phone: {
    templateName: "Cikka_App_Alternate_Number_Otp",
    dltTemplateId: "",
    header: "CKACLB",
  },
  // Account deletion (cikka.club/delete-account). Template id comes from MSG91_TEMPLATE_ID_DELETE_ACCOUNT.
  delete_account: {
    templateName: "Cikka_App_Delete_Account_Otp",
    dltTemplateId: "",
    header: "CKACLB",
  },
} as const;

export const otpReal: OtpService = {
  async sendSms(phone: string, code: string, templateType: OtpTemplateType = "app_login"): Promise<void> {
    const rawNumber = phone.replace(/^\+91/, "").replace(/\D/g, "");

    // Dev bypass: Absolutely no request to MSG91 or any gateway
    if (
      process.env.NODE_ENV !== "production" &&
      (rawNumber === "1111111111" ||
      rawNumber === "11111111111" ||
      rawNumber.endsWith("1111111111") ||
      rawNumber === "9999900000" ||
      rawNumber === "9999999999")
    ) {
      console.log(`[MSG91 BYPASS] Intercepted bypass number ${rawNumber}. ZERO HTTP requests made to MSG91.`);
      return;
    }

    const dltConfig = AIRTEL_DLT_TEMPLATES[templateType] || AIRTEL_DLT_TEMPLATES.app_login;

    // The delete-account SMS must use its own approved template. Never fall back to the login template:
    // that would send "your login OTP" text for an account deletion.
    if (templateType === "delete_account" && !process.env.MSG91_TEMPLATE_ID_DELETE_ACCOUNT && process.env.MSG91_AUTH_KEY) {
      throw new Error("MSG91_TEMPLATE_ID_DELETE_ACCOUNT is not configured");
    }

    // Resolve template ID: specific env var -> general env var -> DLT Template ID
    const envTemplateId =
      (templateType === "app_signup" && process.env.MSG91_TEMPLATE_ID_APP_SIGNUP) ||
      (templateType === "app_login" && process.env.MSG91_TEMPLATE_ID_APP_LOGIN) ||
      (templateType === "seller_signup" && process.env.MSG91_TEMPLATE_ID_SELLER_SIGNUP) ||
      (templateType === "seller_login" && process.env.MSG91_TEMPLATE_ID_SELLER_LOGIN) ||
      (templateType === "team_invite" && process.env.MSG91_TEMPLATE_ID_TEAM_INVITE) ||
      (templateType === "delete_account" && process.env.MSG91_TEMPLATE_ID_DELETE_ACCOUNT) ||
      (templateType === "alt_phone" && (process.env.MSG91_TEMPLATE_ID_ALT_PHONE || process.env.MSG91_TEMPLATE_ID_APP_LOGIN)) ||
      process.env.MSG91_TEMPLATE_ID ||
      dltConfig.dltTemplateId;

    const senderHeader = process.env.MSG91_SENDER_ID || dltConfig.header;

    // 1. MSG91 Gateway Integration (Official v5 DLT OTP API)
    if (process.env.MSG91_AUTH_KEY) {
      const sendViaMsg91 = async (tplId: string) => {
        const msg91Url = `https://control.msg91.com/api/v5/otp?template_id=${tplId}&mobile=91${rawNumber}&otp=${code}&otp_expiry=10&realTimeResponse=1`;
        const response = await fetch(msg91Url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            authkey: process.env.MSG91_AUTH_KEY!,
          },
          body: JSON.stringify({
            Param1: code,
            num: code,
            otp: code,
            // The delete-account template is written with ##var## (MSG91 maps body keys to template variables).
            var: code,
          }),
        });

        const resData = (await response.json().catch(() => ({}))) as { type?: string; message?: string; request_id?: string };
        if (!response.ok || resData.type === "error") {
          throw new Error(`MSG91 OTP delivery failed: ${resData.message || response.statusText}`);
        }
        return resData;
      };

      try {
        const resData = await sendViaMsg91(envTemplateId);
        // Full gateway answer (no OTP in it) so "sent but never arrived" can be traced in MSG91's logs.
        console.log(`[MSG91 OTP Response] template=${envTemplateId} to=+91******${rawNumber.slice(-4)} body=${JSON.stringify(resData)}`);
        console.log(`[MSG91 OTP Success] Sent OTP to +91******${rawNumber.slice(-4)} via ${dltConfig.templateName} (Template ID: ${envTemplateId}) (Request ID: ${resData.request_id || "N/A"})`);
        return;
      } catch (err: any) {
        // Fallback to default approved template if specific template fails
        const fallbackId = process.env.MSG91_TEMPLATE_ID || "6ad258ba61d7b186370091e2";
        if (templateType !== "delete_account" && envTemplateId !== fallbackId) {
          console.warn(`[MSG91 Warning] Template ${envTemplateId} failed (${redactPii(err.message)}). Retrying with approved fallback template ${fallbackId}...`);
          const resData = await sendViaMsg91(fallbackId);
          console.log(`[MSG91 OTP Fallback Success] Sent OTP to +91******${rawNumber.slice(-4)} via fallback template ${fallbackId} (Request ID: ${resData.request_id || "N/A"})`);
          return;
        }
        throw err;
      }
    }

    // 2. Fast2SMS DLT Route Integration
    if (process.env.FAST2SMS_API_KEY && process.env.FAST2SMS_TEMPLATE_ID) {
      const response = await fetch("https://www.fast2sms.com/dev/bulkV2", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          authorization: process.env.FAST2SMS_API_KEY,
        },
        body: JSON.stringify({
          route: "dlt",
          sender_id: process.env.FAST2SMS_SENDER_ID || "CIKKAP",
          message: process.env.FAST2SMS_TEMPLATE_ID,
          variables_values: `${code}|`,
          numbers: rawNumber,
        }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`Fast2SMS sending failed: ${errorText}`);
      }
      return;
    }

    // 3. Fallback check for missing credentials (never print the OTP in production)
    if (process.env.NODE_ENV === "production") return;
    console.log(`
==================================================
  📱 CIKKA DEV OTP GENERATED
  Phone : ${maskPhoneForLog(phone)}
  OTP   : ${code}
==================================================
`);
  },

  async resendSms(phone: string, retryType: "text" | "voice" = "text"): Promise<{ success: boolean; message?: string; requestId?: string }> {
    const rawNumber = phone.replace(/^\+91/, "").replace(/\D/g, "");

    // Dev bypass: Absolutely no resend request to MSG91 or any gateway
    if (
      process.env.NODE_ENV !== "production" &&
      (rawNumber === "1111111111" ||
      rawNumber === "11111111111" ||
      rawNumber.endsWith("1111111111") ||
      rawNumber === "9999900000" ||
      rawNumber === "9999999999")
    ) {
      console.log(`[MSG91 BYPASS] Intercepted resend for bypass number ${rawNumber}. ZERO HTTP requests made to MSG91.`);
      return { success: true, message: "Dev bypass OTP resend simulated (No MSG91 call)" };
    }

    // MSG91 Retry OTP Gateway Integration
    if (process.env.MSG91_AUTH_KEY) {
      const retryUrl = `https://control.msg91.com/api/v5/otp/retry?authkey=${process.env.MSG91_AUTH_KEY}&mobile=91${rawNumber}&retrytype=${retryType}`;

      const response = await fetch(retryUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          authkey: process.env.MSG91_AUTH_KEY,
        },
      });

      const resData = (await response.json().catch(() => ({}))) as { type?: string; message?: string; request_id?: string };

      if (!response.ok || resData.type === "error") {
        throw new Error(`MSG91 Resend OTP failed: ${resData.message || response.statusText}`);
      }

      console.log(`[MSG91 Resend OTP Success] Resent OTP (${retryType}) to +91******${rawNumber.slice(-4)}`);
      return {
        success: true,
        message: resData.message || "OTP resent successfully via MSG91",
        requestId: resData.request_id,
      };
    }

    console.warn(`[SMS Real Mode] Resent OTP (${retryType}) to ${maskPhoneForLog(phone)} (No MSG91_AUTH_KEY configured)`);
    return {
      success: true,
      message: "Resend simulated (no MSG91 keys configured)",
    };
  },

  async sendEmail(email: string, code: string): Promise<void> {
    // Dev convenience only: never print an OTP (or a full email address) in production logs.
    if (process.env.NODE_ENV !== "production") {
      console.log(`
==================================================
  📧 CIKKA EMAIL OTP GENERATED
  Email : ${redactPii(email)}
  OTP   : ${code}
==================================================
`);
    }

    const { sendOtpEmail } = await import("../../utils/resend");
    const result = await sendOtpEmail({
      to: email,
      code,
      purpose: "account verification",
    });

    if (result.success) {
      console.log(`[Resend OTP Email Success] Dispatched OTP email (Resend ID: ${result.id})`);
    } else {
      console.error(`[Resend OTP Email Error] Failed to send OTP to ${email}:`, result.error);
    }
  },
};



