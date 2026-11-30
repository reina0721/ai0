import type { LookupFunction } from "node:net";
import { Client } from "undici";
import { WebSsrfBlockedError, type PublicUrlDestination } from "./ssrf-guard.js";

function matchesNoProxy(url: URL, value: string): boolean {
  if (value === "*") return true;
  const hostname = url.hostname.toLowerCase();
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  return value.split(/[,\s]+/u).filter(Boolean).some(entry => {
    const [, host = entry, entryPort] = /^(.+):(\d+)$/u.exec(entry) ?? [];
    const domain = host.replace(/^\*?\./u, "").toLowerCase();
    return (!entryPort || Number(entryPort) === port) &&
      (hostname === domain || hostname.endsWith("." + domain));
  });
}

function environmentProxyRequired(url: URL): boolean {
  const env = process.env;
  const optedIn = env.NODE_USE_ENV_PROXY === "1" || process.execArgv.includes("--use-env-proxy") ||
    /(?:^|[\s'"])--use-env-proxy(?:$|[\s'"])/u.test(env.NODE_OPTIONS ?? "");
  if (!optedIn) return false;
  const httpProxy = env.http_proxy ?? env.HTTP_PROXY;
  const proxy = url.protocol === "https:" ? (env.https_proxy ?? env.HTTPS_PROXY) || httpProxy : httpProxy;
  return Boolean(proxy && !matchesNoProxy(url, env.no_proxy ?? env.NO_PROXY ?? ""));
}

function pinnedLookup(destination: PublicUrlDestination): LookupFunction {
  const hostname = destination.url.hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  return (requested, options, callback) => {
    const addresses = requested.toLowerCase() === hostname
      ? destination.addresses.filter(record => !options.family || Number(options.family) === record.family)
      : [];
    const first = addresses[0];
    if (!first) {
      callback(new WebSsrfBlockedError("No validated address for the requested connection"), "", 0);
    } else if (options.all) {
      callback(null, addresses.map(({ address, family }) => ({ address, family })));
    } else {
      callback(null, first.address, first.family);
    }
  };
}

export function assertPinnedRouteAvailable(url: URL): void {
  if (environmentProxyRequired(url)) {
    throw new WebSsrfBlockedError("The configured proxy route cannot guarantee a validated destination address");
  }
}

/** Per-hop dispatcher. It cannot reuse sockets or resolve a different origin. */
export function createPinnedDispatcher(destination: PublicUrlDestination): Client {
  assertPinnedRouteAvailable(destination.url);
  return new Client(destination.url.origin, {
    connect: {
      lookup: pinnedLookup(destination),
      autoSelectFamily: true,
      rejectUnauthorized: true
    }
  });
}
