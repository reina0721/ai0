import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { consoleConfigSchemaFacet } from "@kernelbrand/sdk";
import { expect, it } from "vitest";
import { createDefaultDaemonRuntime } from "./index.js";

it("waits for extension teardown on daemon shutdown after immediately withdrawing registrations", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "kernelbrand-ext-shutdown-")));
  const daemon = createDefaultDaemonRuntime({
    instanceDir: join(root, "instance.agent"),
    builtinPluginsDir: join(root, "plugins"),
    ownerMasterToken: "shutdown-test-token"
  });
  let finish!: () => void;
  const cleanup = new Promise<void>(resolve => { finish = resolve; });
  daemon.extensionHost.mountPackage({
    manifest: {
      manifest_version: "2.0.0", extension_id: "test.daemon-shutdown", display_name: "Shutdown fixture",
      version: "1", author: "test", carrier_kind: "native_code_plugin", facets: [consoleConfigSchemaFacet.id],
      permissions: {
        read_blackboard_domains: [], propose_mutation_domains: [], max_audience_scope: "only_owner", network_access: false
      }
    },
    activate(scope) {
      scope.contributeFacet(consoleConfigSchemaFacet, { fields: [] });
      scope.onDispose(() => cleanup);
    }
  });
  let complete = false;
  try {
    const closed = daemon.close();
    void closed.then(() => { complete = true; });
    expect(daemon.extensionHost.getPackage("test.daemon-shutdown")).toBeUndefined();
    expect(daemon.close()).toBe(closed);
    await Promise.resolve();
    expect(complete).toBe(false);
    finish();
    await closed;
    expect(complete).toBe(true);
  } finally {
    finish();
    await daemon.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  }
});
