import { join } from "node:path";
import { Hono } from "hono";
import { readConsoleStudioConfig, readInstanceArchiveConfig } from "@kernelbrand/storage";
import { type KernelBrandDaemonRuntime } from "./index.js";
import { parseMode, isOwnerRequest } from "./http-helpers.js";

export function registerPluginHttpRoutes(app: Hono, runtime: KernelBrandDaemonRuntime): void {
  const enabledOverrideMap = (): Map<string, boolean> => {
    const studio = readConsoleStudioConfig(runtime.instanceDir);
    return new Map(studio.ecosystem.plugins.map((entry) => [entry.id, entry.enabled]));
  };

  app.use("/api/plugins/*", async (_c, next) => {
    await runtime.refreshCapabilities();
    await next();
  });

  app.get("/api/plugins", (c) =>
    c.json({ ok: true, plugins: runtime.pluginLoader.listDescriptors(enabledOverrideMap(), runtime.extensionHost) })
  );

  app.get("/api/plugins/:extensionId/manifest", (c) => {
    const extensionId = decodeURIComponent(c.req.param("extensionId"));
    const descriptor = runtime.pluginLoader.getDescriptor(extensionId, enabledOverrideMap(), runtime.extensionHost);
    if (!descriptor) return c.json({ error: "PLUGIN_NOT_FOUND" }, 404);
    return c.json({ ok: true, plugin: descriptor });
  });

  app.on("POST", ["/api/plugins/:extensionId/channel-token", "/api/plugins/:extensionId/stage-token"], (c) => {
    if (!isOwnerRequest(runtime, c)) return c.json({ error: "UNAUTHORIZED" }, 401);
    const extensionId = decodeURIComponent(c.req.param("extensionId"));
    const descriptor = runtime.pluginLoader.getDescriptor(extensionId, enabledOverrideMap());
    if (!descriptor || !descriptor.enabled) return c.json({ error: "PLUGIN_NOT_AVAILABLE" }, 404);
    const pagePath = c.req.query("page");
    const pages = descriptor.pages?.filter((page) => page.channel_id && (!pagePath || page.path === pagePath)) ?? [];
    if (pages.length !== 1) return c.json({ error: "UI_ENTRY_UNAVAILABLE" }, 409);
    const channelId = pages[0]!.channel_id!;
    const target = parseMode(c.req.query("mode"));
    const host = target === "live" ? runtime.extensionHost : runtime.sandboxExtensionHost;
    if (host.getPackage(extensionId)?.status !== "active") return c.json({ error: "PLUGIN_INACTIVE" }, 409);
    const expiresAt = (target === "live" ? runtime.virtualClock : runtime.sandboxClock).nowMs() + 24 * 60 * 60 * 1000;
    const token = runtime.channelGateway.issueScopedCapabilityToken(
      {
        channel_id: channelId,
        principal_id: "owner:local",
        instance_id: readInstanceArchiveConfig(runtime.instanceDir).manifest.instance_id,
        plugin_id: extensionId,
        generation: runtime.generation(extensionId, target),
        target,
        max_audience_privacy_ceiling: runtime.pluginLoader.getPlugin(extensionId)!.manifest.permissions.max_audience_scope,
        allowed_modalities: ["text", "typing_activity", "vad_activity", "window_focus"],
        expires_at_ts_ms: expiresAt
      },
      runtime.ownerMasterToken
    );
    return c.json({ ok: true, extensionId, channelId, token, expiresAt });
  });

  app.get("/api/plugins/:extensionId/assets/*", (c) => {
    const match = /^\/api\/plugins\/([^/]+)\/assets\/(.+)$/u.exec(c.req.path);
    if (!match) return c.json({ error: "INVALID_PLUGIN_ASSET_PATH" }, 400);
    const extensionId = decodeURIComponent(match[1]!);
    const assetPath = match[2]!
      .split("/")
      .map((segment) => decodeURIComponent(segment))
      .join("/");
    const asset = runtime.pluginLoader.readPluginAsset(extensionId, assetPath);
    if (!asset) return c.json({ error: "PLUGIN_ASSET_NOT_FOUND" }, 404);
    return new Response(new Uint8Array(asset.content), {
      status: 200,
      headers: {
        "content-type": asset.contentType,
        "cache-control": "no-store"
      }
    });
  });
}
