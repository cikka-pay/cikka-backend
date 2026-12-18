/**
 * Hubble returns `validTill` per voucher. It can be an ISO string ("2027-12-19", "2027-12-19T18:29:59.000Z"),
 * a DD-MM-YYYY / DD/MM/YYYY date, or an epoch number. Returns an end-of-day (IST) Date, or null when
 * there is no usable date ("Never Expires", empty, garbage).
 */
export function parseHubbleValidTill(raw: unknown): Date | null {
  if (raw == null) return null;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const ms = raw < 1e12 ? raw * 1000 : raw;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const s = String(raw).trim();
  if (!s || /never|no\s*expiry|na$|n\/a/i.test(s)) return null;

  const dmy = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(s);
  if (dmy) return endOfDayIst(Number(dmy[3]), Number(dmy[2]), Number(dmy[1]));

  const ymd = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (ymd) return endOfDayIst(Number(ymd[1]), Number(ymd[2]), Number(ymd[3]));

  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

function endOfDayIst(y: number, m: number, d: number): Date | null {
  if (m < 1 || m > 12 || d < 1 || d > 31 || y < 2000 || y > 2200) return null;
  // 23:59:59 IST (UTC+5:30) = 18:29:59 UTC the same calendar day
  const dt = new Date(Date.UTC(y, m - 1, d, 18, 29, 59));
  return Number.isNaN(dt.getTime()) ? null : dt;
}

export const isVoucherExpired = (validTill: Date | string | null | undefined, now = new Date()): boolean => {
  if (!validTill) return false;
  const t = new Date(validTill).getTime();
  return Number.isFinite(t) && t < now.getTime();
};
