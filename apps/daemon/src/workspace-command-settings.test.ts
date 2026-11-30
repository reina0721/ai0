import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeExtensionRuntimeConfig } from "@kernelbrand/storage";
import { ExtensionCoreHost } from "@kernelbrand/sdk";
import { expect, it } from "vitest";
import { createDefaultDaemonRuntime } from "./index.js";
import { RuntimePluginLoader } from "./plugin-loader.js";

const id = "builtin.workspace-tools";

it("distinguishes new command timeout defaults from previously persisted workspace installations", () => {
  const loader = new RuntimePluginLoader();
  const fresh = new ExtensionCoreHost();
  const implicit = new ExtensionCoreHost();
  const explicit = new ExtensionCoreHost();
  try {
    expect(loader.getPluginConfig(fresh, id).config).toMatchObject({
      command_timeout_ms: 300_000, command_default_timeout_ms: 15_000
    });
    loader.seedPersistedConfig(implicit, id, {});
    expect(loader.getPluginConfig(implicit, id).config).toMatchObject({
      command_timeout_ms: 15_000, command_default_timeout_ms: 15_000
    });
    loader.seedPersistedConfig(explicit, id, { command_timeout_ms: 60_000 });
    expect(loader.getPluginConfig(explicit, id).config).toMatchObject({
      command_timeout_ms: 60_000, command_default_timeout_ms: 60_000
    });
    loader.configure(explicit, id, { command_default_timeout_ms: 120_000 });
    expect(loader.getPluginConfig(explicit, id).config).toMatchObject({
      command_timeout_ms: 60_000, command_default_timeout_ms: 120_000
    });
  } finally {
    fresh.dispose();
    implicit.dispose();
    explicit.dispose();
  }
});

it("preserves both timeout fields when a workspace configuration is saved and reopened", async () => {
  const root = mkdtempSync(join(tmpdir(), "kernelbrand-workspace-command-config-"));
  const instanceDir = join(root, "workspace.agent");
  writeExtensionRuntimeConfig(instanceDir, id, {}, {
    enabled: false, facets: ["agent.tool_provider"]
  });
  const start = () => createDefaultDaemonRuntime({ instanceDir, ownerMasterToken: "workspace-command-settings" });
  let runtime = start();
  try {
    await runtime.refreshCapabilities();
    expect(runtime.pluginLoader.getPluginConfig(runtime.extensionHost, id).config).toMatchObject({
      command_timeout_ms: 15_000, command_default_timeout_ms: 15_000
    });
    await runtime.reloadExtension(id, "live", { command_default_timeout_ms: 45_000 });
    await runtime.close();
    runtime = start();
    await runtime.refreshCapabilities();
    expect(runtime.pluginLoader.getPluginConfig(runtime.extensionHost, id).config).toMatchObject({
      command_timeout_ms: 15_000, command_default_timeout_ms: 45_000
    });
  } finally {
    await runtime.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
