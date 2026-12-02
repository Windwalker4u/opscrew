import { BlockList, isIP } from "node:net";

const LOCAL_RANGES = new BlockList();
LOCAL_RANGES.addSubnet("127.0.0.0", 8, "ipv4");
LOCAL_RANGES.addSubnet("10.0.0.0", 8, "ipv4");
LOCAL_RANGES.addSubnet("172.16.0.0", 12, "ipv4");
LOCAL_RANGES.addSubnet("192.168.0.0", 16, "ipv4");
LOCAL_RANGES.addAddress("::1", "ipv6");
LOCAL_RANGES.addSubnet("fc00::", 7, "ipv6");

/**
 * Whether `url` points at this machine or a private network: `localhost`, loopback, or a private
 * range (127.0.0.0/8, 10/8, 172.16/12, 192.168/16, ::1, fc00::/7). Decided from the URL's host
 * alone, without DNS, so a public name that resolves to a private address is not local.
 */
export function isLocalUrl(url: URL): boolean {
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
  if (host === "localhost") return true;
  const family = isIP(host);
  if (family === 0) return false;
  return LOCAL_RANGES.check(host, family === 4 ? "ipv4" : "ipv6");
}
