export const AWB_NOT_GENERATED = "AWB_NOT_GENERATED";
export const AWB_NOT_GENERATED_MESSAGE =
  "The courier did not issue a shipping label number (AWB) for this order. The order was not packed. Please try again in a few minutes.";

export type PackPushResult = {
  status: string;
  message?: string;
  awb_number?: string;
  shipway_order_id?: string;
  shipway_shipment_id?: string;
  carrier_name?: string;
  label_url?: string;
};

export type PackBookingOutcome =
  | { ok: true; reused: boolean; awb: string; push: PackPushResult | null }
  | { ok: false; code: "SHIPWAY_FAILED" | typeof AWB_NOT_GENERATED; message: string };

/**
 * Resolves the AWB for Pack. Reuses an existing AWB (idempotent, no second booking); otherwise books via `push`.
 * A "success" response without an AWB is a failure: callers must not mark the order PACKED.
 */
export async function resolvePackAwb(existingAwb: string | null | undefined, push: () => Promise<PackPushResult>): Promise<PackBookingOutcome> {
  const existing = (existingAwb || "").trim();
  if (existing) return { ok: true, reused: true, awb: existing, push: null };

  const res = await push();
  if (res.status === "failed") {
    return { ok: false, code: "SHIPWAY_FAILED", message: res.message || "Shipway could not create shipment." };
  }
  const awb = (res.awb_number || "").trim();
  if (!awb) {
    return { ok: false, code: AWB_NOT_GENERATED, message: AWB_NOT_GENERATED_MESSAGE };
  }
  return { ok: true, reused: false, awb, push: res };
}
