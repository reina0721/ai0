import { existsSync, readFileSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAdaptorServer } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { type Ai0DaemonRuntime } from "./index.js";
import { registerStudioHttpRoutes } from "./studio-http-routes.js";
import { registerPluginHttpRoutes } from "./plugin-http-routes.js";
import { registerAdminHttpRoutes } from "./admin-http-routes.js";
import { registerChannelHttpRoutes } from "./channel-http-routes.js";
import { registerWebhookIngress } from "./webhook-ingress.js";

export interface DaemonHttpServerOptions {
  consoleDistDir?: string;
}

const DEFAULT_CONSOLE_DIST_DIR = fileURLToPath(
  new URL("../../console/dist/client", import.meta.url)
);

export function createUnifiedDaemonHttpApp(
  runtime: Ai0DaemonRuntime,
  options: DaemonHttpServerOptions = {}
): Hono {
  const app = new Hono();

  app.onError((error, c) =>
    c.json(
      {
        error: "DAEMON_HTTP_ERROR",
        message: error instanceof Error ? error.message : String(error)
      },
      500
    )
  );

  // Disable caching on dynamic API / Protocol / Health routes
  app.use("/api/*", async (c, next) => {
    await next();
    if (!c.res.headers.has("cache-control")) {
      c.res.headers.set("cache-control", "no-store");
    }
  });
  app.use("/protocol/*", async (c, next) => {
    await next();
    c.res.headers.set("cache-control", "no-store");
  });

  app.get("/healthz", (c) => {
    c.header("cache-control", "no-store");
    const readiness = runtime.computeReadiness();
    return c.json({
      ok: true,
      alive: true,
      service: "ai0-daemon",
      stage: readiness.stage,
      hasActiveInstance: runtime.hasActiveInstance,
      instanceDir: runtime.hasActiveInstance ? runtime.instanceDir : null,
      stateRev: runtime.coordinator.getSnapshot().state_rev
    });
  });
  app.get("/readyz", (c) => {
    c.header("cache-control", "no-store");
    const readiness = runtime.computeReadiness();
    return c.json(readiness, readiness.ready ? 200 : 503);
  });

  registerStudioHttpRoutes(app, runtime);
  registerPluginHttpRoutes(app, runtime);
  registerAdminHttpRoutes(app, runtime);
  registerChannelHttpRoutes(app, runtime);
  registerWebhookIngress(app, runtime);

  // ---------------------------------------------------------------------------
  // Production Console SPA Static Hosting + History Fallback
  // ---------------------------------------------------------------------------
  const consoleDistDir =
    options.consoleDistDir ?? process.env.AI0_CONSOLE_DIST_DIR ?? DEFAULT_CONSOLE_DIST_DIR;
  const indexHtmlPath = join(consoleDistDir, "index.html");

  if (existsSync(consoleDistDir)) {
    app.use(
      "/assets/*",
      serveStatic({
        root: consoleDistDir
      })
    );
    app.use(
      "/*",
      serveStatic({
        root: consoleDistDir
      })
    );
  }

  app.get("*", (c) => {
    if (c.req.path.startsWith("/api/") || c.req.path.startsWith("/protocol/")) {
      return c.json({ error: "NOT_FOUND" }, 404);
    }
    if (existsSync(indexHtmlPath)) {
      c.header("cache-control", "no-store");
      return c.html(readFileSync(indexHtmlPath, "utf8"));
    }
    c.header("cache-control", "no-store");
    return c.html(
      `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"/><title>ai0 Daemon</title></head><body><h1>ai0 Daemon API Running</h1><p>Console static bundle not built yet. Run <code>pnpm dev</code> (Vite HMR on port 4173) or <code>pnpm build</code>.</p></body></html>`
    );
  });

  app.notFound((c) => c.json({ error: "NOT_FOUND" }, 404));

  return app;
}

export function createUnifiedDaemonHttpServer(
  runtime: Ai0DaemonRuntime,
  options: DaemonHttpServerOptions = {}
): Server {
  const app = createUnifiedDaemonHttpApp(runtime, options);
  const server = createAdaptorServer({ fetch: app.fetch }) as Server;
  runtime.duplexPeerBus.attachToHttpServer(server);
  return server;
}
