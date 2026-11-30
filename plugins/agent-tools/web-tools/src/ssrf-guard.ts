import { lookup as dnsLookup } from "node:dns/promises";
import { addAbortListener } from "node:events";
import { isIP } from "node:net";

export class WebSsrfBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebSsrfBlockedError";
  }
}

export type DnsLookupFn = (hostname: string) => Promise<readonly { address: string; family: number }[]>;

export interface PublicUrlDestination {
  readonly url: URL;
  readonly addresses: ReadonlyArray<{ readonly address: string; readonly family: 4 | 6 }>;
}

function parseIpv4Octets(ip: string): [number, number, number, number] | undefined {
  const parts = ip.split(".");
  if (parts.length !== 4) return undefined;
  const nums = parts.map((p) => (/^\d+$/u.test(p) ? Number(p) : NaN));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return undefined;
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isBlockedIpv4(octets: [number, number, number, number]): boolean {
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata (169.254.169.254)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24, TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // deprecated 6to4 relay anycast
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast & reserved/broadcast
  return false;
}

export function isBlockedIpAddress(rawAddress: string): boolean {
  const clean = rawAddress.trim().replace(/^\[|\]$/gu, "").toLowerCase();
  if (clean.includes("%")) return true; // An interface-scoped address is not a public target.
  const family = isIP(clean);
  if (family === 4) {
    const octets = parseIpv4Octets(clean);
    return !octets || isBlockedIpv4(octets);
  }
  if (family !== 6) {
    return true;
  }

  // URL normalization collapses expanded zero groups and dotted IPv4 tails.
  const ipv6 = new URL(`http://[${clean}]`).hostname.slice(1, -1);
  if (ipv6.startsWith("::ffff:")) {
    const [hi, lo] = ipv6.slice("::ffff:".length).split(":").map(value => Number.parseInt(value, 16));
    return isBlockedIpv4([hi! >> 8, hi! & 0xff, lo! >> 8, lo! & 0xff]);
  }

  const [first, second = 0] = ipv6.split(":").map(value => value ? Number.parseInt(value, 16) : 0);
  // Direct HTTPS targets use global unicast. Exclude special-use ranges, including
  // transition mechanisms and documentation prefixes inside 2000::/3.
  return first! < 0x2000 || first! >= 0x4000 ||
    (first === 0x2001 && (second < 0x0200 || second === 0x0db8)) ||
    first === 0x2002 || (first === 0x3fff && second < 0x1000);
}

const defaultDnsLookup: DnsLookupFn = async (hostname: string) =>
  dnsLookup(hostname, { all: true, order: "verbatim" });

async function resolveWithSignal(hostname: string, lookupFn: DnsLookupFn, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!signal) return lookupFn(hostname);
  let subscription: Disposable | undefined;
  const cancelled = new Promise<never>((_resolve, reject) => {
    subscription = addAbortListener(signal, () => reject(signal.reason));
  });
  try {
    const records = await Promise.race([lookupFn(hostname), cancelled]);
    signal.throwIfAborted();
    return records;
  } finally {
    subscription?.[Symbol.dispose]();
  }
}

export async function resolveSafePublicUrl(
  rawUrl: string,
  { lookupFn = defaultDnsLookup, signal, checkRoute }: {
    lookupFn?: DnsLookupFn;
    signal?: AbortSignal;
    checkRoute?: (url: URL) => void;
  } = {}
): Promise<PublicUrlDestination> {
  signal?.throwIfAborted();
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new WebSsrfBlockedError(`Invalid URL: ${rawUrl}`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new WebSsrfBlockedError(`Unsupported URL protocol: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new WebSsrfBlockedError("Credentials in URL are forbidden");
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  const domain = hostname.replace(/\.$/u, "");
  if (
    !domain ||
    domain === "localhost" ||
    domain.endsWith(".localhost") ||
    domain.endsWith(".local") ||
    domain.endsWith(".internal")
  ) {
    throw new WebSsrfBlockedError(`Blocked internal hostname: ${hostname}`);
  }

  const literalFamily = isIP(hostname);
  if (literalFamily === 4 || literalFamily === 6) {
    if (isBlockedIpAddress(hostname)) {
      throw new WebSsrfBlockedError(`Blocked private or loopback IP literal: ${hostname}`);
    }
    checkRoute?.(parsed);
    return { url: parsed, addresses: [{ address: hostname, family: literalFamily }] };
  }

  checkRoute?.(parsed);
  const resolved = await resolveWithSignal(hostname, lookupFn, signal);
  if (!resolved.length) {
    throw new WebSsrfBlockedError(`DNS resolution returned no addresses for ${hostname}`);
  }
  const addresses: Array<{ address: string; family: 4 | 6 }> = [];
  for (const { address, family } of resolved) {
    if ((family !== 4 && family !== 6) || family !== isIP(address) || isBlockedIpAddress(address)) {
      throw new WebSsrfBlockedError(`Blocked SSRF target ${hostname} -> ${address}`);
    }
    addresses.push({ address, family });
  }
  return { url: parsed, addresses };
}

export async function assertSafePublicUrl(rawUrl: string, lookupFn?: DnsLookupFn): Promise<URL> {
  return (await resolveSafePublicUrl(rawUrl, { lookupFn })).url;
}
