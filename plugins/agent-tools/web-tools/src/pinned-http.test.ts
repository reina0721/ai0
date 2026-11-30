import { createServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import net, { type AddressInfo, type LookupFunction, type TcpNetConnectOpts } from "node:net";
import tls from "node:tls";
import { gzipSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import { createWebToolDefinitions } from "./index.js";
import { fixtureTlsCertificate, fixtureTlsKey } from "./test-tls-fixture.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function connectFixture(lookup: LookupFunction | undefined, onAddress: (address: unknown) => void): LookupFunction {
  return (host, options, callback) => {
    if (!lookup) return callback(new Error("Missing pinned lookup"), "", 0);
    lookup(host, options, (error, record, family) => {
      if (error) return callback(error, "", 0);
      onAddress(record);
      // The fixture simulates the network link after inspecting the address used by the real socket connector.
      if (options.all) callback(null, [{ address: "127.0.0.1", family: 4 }]);
      else callback(null, "127.0.0.1", family === 4 ? family : 4);
    });
  };
}

async function listen(server: ReturnType<typeof createServer> | ReturnType<typeof createTlsServer>): Promise<number> {
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

async function close(server: ReturnType<typeof createServer> | ReturnType<typeof createTlsServer>): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}

function webFetch(options?: Parameters<typeof createWebToolDefinitions>[0]) {
  const tool = createWebToolDefinitions(options).find(definition => definition.name === "web.fetch_url")!;
  return (url: string, signal = new AbortController().signal) =>
    tool.execute({ kind: "tool", id: "fetch", name: tool.name, input: { url } }, signal);
}

it("connects through only the validated addresses at the first hop and every redirect, preserving HTTP host and gzip decoding", async () => {
  const original = net.connect;
  const attempts: { host: string; addresses: unknown }[] = [];
  vi.spyOn(net, "connect").mockImplementation(((options: TcpNetConnectOpts, listener?: () => void) => original({
    ...options,
    lookup: connectFixture(options.lookup, addresses => attempts.push({ host: options.host!, addresses }))
  }, listener)) as typeof net.connect);
  const received: string[] = [];
  const server = createServer((request, response) => {
    received.push(request.headers.host!);
    const port = (server.address() as AddressInfo).port;
    if (request.url === "/initial") {
      response.writeHead(302, { Location: `http://redirect.example.test:${port}/follow` });
      response.write("Discard the redirect response");
      return;
    }
    if (request.url === "/repeat") {
      response.writeHead(302, { Location: "/follow" });
      response.end();
      return;
    }
    response.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" });
    response.end(gzipSync("Pinned fixture"));
  });
  try {
    const port = await listen(server);
    const publicV4 = { address: "93.184.216.34", family: 4 };
    const publicV6 = { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 };
    const redirectedV4 = { address: "1.1.1.1", family: 4 };
    const lookup = vi.fn(async (hostname: string) => hostname === "public.example.test" ? [publicV4, publicV6] : [redirectedV4]);
    expect(await webFetch({ lookupFn: lookup })(`http://public.example.test:${port}/initial`)).toMatchObject({
      status: "verified", value: { finalUrl: `http://redirect.example.test:${port}/follow`, content: "Pinned fixture" }
    });
    expect(lookup.mock.calls).toEqual([["public.example.test"], ["redirect.example.test"]]);
    expect(attempts).toEqual([
      { host: "public.example.test", addresses: [publicV4, publicV6] },
      { host: "redirect.example.test", addresses: [redirectedV4] }
    ]);
    expect(received).toEqual([`public.example.test:${port}`, `redirect.example.test:${port}`]);

    const changed = vi.fn().mockResolvedValueOnce([publicV4]).mockResolvedValueOnce([{ address: "127.0.0.1", family: 4 }]);
    expect(await webFetch({ lookupFn: changed })(`http://public.example.test:${port}/repeat`)).toMatchObject({
      status: "failed", error: expect.stringContaining("127.0.0.1")
    });
    expect(changed.mock.calls).toEqual([["public.example.test"], ["public.example.test"]]);
    expect(attempts).toHaveLength(3);
    expect(received).toHaveLength(3);
  } finally { await close(server); }
});

it("preserves SNI, HTTP Host, and normal certificate verification on the pinned HTTPS connection", async () => {
  const original = tls.connect;
  const attempts: { host?: string; servername?: string; rejectsUnauthorized?: boolean; addresses: unknown }[] = [];
  const tlsErrors: string[] = [];
  vi.spyOn(tls, "connect").mockImplementation(((options: tls.ConnectionOptions, listener?: () => void) => {
    const socket = original({
      ...options, ca: fixtureTlsCertificate,
      lookup: connectFixture(options.lookup, addresses => attempts.push({
        host: options.host, servername: options.servername, rejectsUnauthorized: options.rejectUnauthorized, addresses
      }))
    }, listener);
    socket.on("error", error => tlsErrors.push((error as NodeJS.ErrnoException).code ?? error.message));
    return socket;
  }) as typeof tls.connect);
  const received: string[] = [];
  const server = createTlsServer({ key: fixtureTlsKey, cert: fixtureTlsCertificate }, (request, response) => {
    received.push(request.headers.host!);
    response.end("HTTPS fixture");
  });
  try {
    const port = await listen(server);
    const pinned = { address: "1.1.1.1", family: 4 };
    const lookup = vi.fn(async () => [pinned]);
    const invoke = webFetch({ lookupFn: lookup });
    expect(await invoke(`https://public.example.test:${port}/`)).toMatchObject({
      status: "verified", value: { content: "HTTPS fixture" }
    });
    expect(await invoke(`https://wrong.example.test:${port}/`)).toMatchObject({ status: "failed" });
    expect(tlsErrors).toContain("ERR_TLS_CERT_ALTNAME_INVALID");
    expect(attempts).toEqual(["public.example.test", "wrong.example.test"].map(host => ({
      host, servername: host, rejectsUnauthorized: true, addresses: [pinned]
    })));
    expect(received).toEqual([`public.example.test:${port}`]);
  } finally { await close(server); }
});

it("stops a cancelled or timed out request during DNS resolution without leaving lookup completion coupled to a connection", async () => {
  const socket = vi.spyOn(net, "connect");
  const pending = vi.fn(() => new Promise<never>(() => undefined));
  const controller = new AbortController();
  const reason = new Error("Cancelled by owner");
  const outcome = webFetch({ lookupFn: pending })("http://public.example.test", controller.signal);
  controller.abort(reason);
  await expect(outcome).rejects.toBe(reason);
  expect(await webFetch({ lookupFn: pending, request_timeout_ms: 500 })("http://public.example.test")).toMatchObject({
    status: "failed", error: "Request timed out after 500ms"
  });
  expect(pending).toHaveBeenCalledTimes(2);
  expect(socket).not.toHaveBeenCalled();
});

it("cancels a streaming response and closes the pinned connection", async () => {
  const original = net.connect;
  vi.spyOn(net, "connect").mockImplementation(((options: TcpNetConnectOpts, listener?: () => void) => original({
    ...options, lookup: connectFixture(options.lookup, () => undefined)
  }, listener)) as typeof net.connect);
  let start!: () => void;
  let disconnect!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const closed = new Promise<void>(resolve => { disconnect = resolve; });
  const server = createServer((_request, response) => {
    response.once("close", disconnect);
    response.writeHead(200, { "content-type": "text/plain" });
    response.write("Body started");
    start();
  });
  try {
    const port = await listen(server);
    const user = new AbortController();
    const fetch = webFetch({ lookupFn: async () => [{ address: "1.1.1.1", family: 4 }] });
    const result = fetch(`http://public.example.test:${port}/`, user.signal);
    const cancelled = expect(result).rejects.toThrow();
    await started;
    user.abort(new Error("Stop streaming"));
    await cancelled;
    await closed;
  } finally { await close(server); }
});

it("honors opted-in proxy policy and a target-specific NO_PROXY bypass before DNS", async () => {
  vi.stubEnv("NODE_USE_ENV_PROXY", "1");
  vi.stubEnv("http_proxy", "http://proxy.example.test:4080");
  vi.stubEnv("no_proxy", ".direct.example.test:8092");
  const lookup = vi.fn(async () => [{ address: "192.168.0.1", family: 4 }]);
  const fetch = webFetch({ lookupFn: lookup });
  for (const url of ["http://public.example.test", "http://sub.direct.example.test:8093", "http://bad-direct.example.test:8092"]) {
    expect(await fetch(url)).toMatchObject({ status: "failed", error: expect.stringContaining("configured proxy") });
  }
  expect(lookup).not.toHaveBeenCalled();
  expect(await fetch("http://sub.direct.example.test:8092")).toMatchObject({
    status: "failed", error: expect.stringContaining("192.168.0.1")
  });
  expect(lookup.mock.calls).toEqual([["sub.direct.example.test"]]);
});
