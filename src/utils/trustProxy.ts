/**
 * Express `trust proxy` from env TRUST_PROXY so req.ip is the real client, not the proxy.
 *  - unset: production => 1 (one proxy hop: ngrok / ALB / Render / nginx), otherwise false
 *  - "true" / "false"; an integer hop count ("2"); or a comma list of IPs/CIDRs/names ("loopback,10.0.0.0/8")
 */
export function parseTrustProxy(raw: string | undefined, nodeEnv = process.env.NODE_ENV): boolean | number | string {
  const v = (raw ?? "").trim();
  if (!v) return nodeEnv === "production" ? 1 : false;
  if (/^true$/i.test(v)) return true;
  if (/^false$/i.test(v)) return false;
  if (/^\d+$/.test(v)) return Number(v);
  return v;
}
