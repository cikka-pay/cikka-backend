import dns from "node:dns";
import { isIP } from "node:net";

/** True for loopback / private / link-local / carrier-grade NAT / multicast / unspecified addresses (v4 and v6). */
export function isPrivateAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19)) || (a === 192 && b === 0);
  }
  if (v === 6) {
    const x = ip.toLowerCase();
    if (x === "::" || x === "::1") return true;
    const mapped = x.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateAddress(mapped[1]);
    return x.startsWith("fc") || x.startsWith("fd") || x.startsWith("fe8") || x.startsWith("fe9") || x.startsWith("fea") || x.startsWith("feb") || x.startsWith("ff");
  }
  return true; // not an IP: treat as unsafe
}

/**
 * dns.lookup replacement for http(s).Agent: resolves the host and refuses to connect when ANY
 * resolved address is private. Because the check happens at connect time on the address that will
 * actually be used, DNS rebinding cannot slip a private address in after validation.
 */
export function safeLookup(hostname: string, options: any, callback: (...args: any[]) => void) {
  const opts = typeof options === "function" ? {} : options || {};
  const cb = typeof options === "function" ? options : callback;
  dns.lookup(hostname, { ...opts, all: true }, (err, addresses: any) => {
    if (err) return cb(err);
    const list: Array<{ address: string; family: number }> = Array.isArray(addresses) ? addresses : [{ address: addresses, family: isIP(addresses) }];
    if (!list.length || list.some((a) => isPrivateAddress(a.address))) {
      return cb(Object.assign(new Error("Blocked: host resolves to a private or internal address"), { code: "ESSRF" }));
    }
    if (opts.all) return cb(null, list);
    return cb(null, list[0].address, list[0].family);
  });
}
