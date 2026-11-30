import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { type KernelBrandDaemonRuntime } from "./index.js";
import { parseMode, readJsonObject } from "./http-helpers.js";

export function registerAdminHttpRoutes(app: Hono, runtime: KernelBrandDaemonRuntime): void {
  app.get("/api/admin/v1/snapshot", async (c) => {
    const mode = parseMode(c.req.query("mode"));
    const snapshot = await runtime.buildConsoleLiveSnapshot(mode);
    return c.json(snapshot);
  });

  app.get("/api/admin/v1/telemetry/stream", (c) =>
    streamSSE(c, async (stream) => {
      await stream.writeSSE({
        data: JSON.stringify({ track: "[SYS]", payload: { connected: true } })
      });
      const unsubscribe = runtime.adminServer.subscribeTelemetry((frame) => {
        void stream.writeSSE({ data: JSON.stringify(frame) });
      });
      await new Promise<void>((resolve) => {
        stream.onAbort(() => {
          unsubscribe();
          resolve();
        });
      });
    })
  );

  app.all("/api/admin/v1/*", async (c) => {
    const method = c.req.method.toUpperCase();
    const headers: Record<string, string | undefined> = {};
    c.req.raw.headers.forEach((value, key) => {
      headers[key] = value;
    });
    const url = new URL(c.req.url);
    const body = method === "GET" || method === "HEAD" ? undefined : await readJsonObject(c);
    const result = await runtime.adminServer.handleRequest({
      method,
      signal: c.req.raw.signal,
      path: url.pathname,
      headers,
      query: Object.fromEntries(url.searchParams.entries()),
      body
    });
    return c.json(result.body, result.status as ContentfulStatusCode);
  });
}
