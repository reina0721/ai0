import { existsSync, readFileSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAdaptorServer } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono, type Context } from "hono";
import { loadProductConfig } from "../../../scripts/product-config.mjs";
import { brandConsoleHtml, escapeHtml } from "../../../scripts/product-html.mjs";
import { type KernelBrandDaemonRuntime } from "./index.js";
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
  runtime: KernelBrandDaemonRuntime,
  options: DaemonHttpServerOptions = {}
): Hono {
  const app = new Hono();
  const { name, id } = loadProductConfig({ root: runtime.dataDirectories.projectRoot });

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

  app.get("/api/public/v1/brand", c => c.json({ name, id }));
  app.get("/healthz", (c) => {
    c.header("cache-control", "no-store");
    const readiness = runtime.computeReadiness();
    return c.json({
      ok: true,
      alive: true,
      service: "kernelbrand-daemon",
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
    options.consoleDistDir ?? process.env.KERNELBRAND_CONSOLE_DIST_DIR ?? DEFAULT_CONSOLE_DIST_DIR;
  const indexHtmlPath = join(consoleDistDir, "index.html");
  const serveConsole = (c: Context) => {
    c.header("cache-control", "no-store");
    if (existsSync(indexHtmlPath)) return c.html(brandConsoleHtml(readFileSync(indexHtmlPath, "utf8"), name));
    const escaped = escapeHtml(name);
    return c.html(
      `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"/><title>${escaped} · 守护进程</title></head><body><h1>${escaped} 守护进程已启动</h1><p>运行 <code>pnpm dev</code> 启动开发控制台，或运行 <code>pnpm build</code> 构建控制台。</p></body></html>`
    );
  };
  app.get("/", serveConsole);
  app.get("/index.html", serveConsole);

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
    return serveConsole(c);
  });

  app.notFound((c) => c.json({ error: "NOT_FOUND" }, 404));

  return app;
}

export function createUnifiedDaemonHttpServer(
  runtime: KernelBrandDaemonRuntime,
  options: DaemonHttpServerOptions = {}
): Server {
  const app = createUnifiedDaemonHttpApp(runtime, options);
  const server = createAdaptorServer({ fetch: app.fetch }) as Server;
  runtime.duplexPeerBus.attachToHttpServer(server);
  return server;
}
