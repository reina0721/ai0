import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentModelAdapterFacet } from "@kernelbrand/sdk";
import { expect, it } from "vitest";
import { createDefaultDaemonRuntime, createUnifiedDaemonHttpApp } from "./index.js";
import { activeApprovalInstanceId } from "./pending-approvals.js";

it("reviews the saved agent change set after restart and applies it once in its original scope", async () => {
  expect(process.env.KERNELBRAND_WORKSPACE_STATE_DIR).toBeTruthy();
  const root = mkdtempSync(join(tmpdir(), "kernelbrand-approval-diff-")),
    workspace = join(root, "workspace");
  mkdirSync(workspace);
  const headers = { "x-kernelbrand-owner-token": "workspace-review-owner", "content-type": "application/json" };
  function start() {
    const runtime = createDefaultDaemonRuntime({
      instanceDir: join(root, "test.agent"),
      ownerMasterToken: headers["x-kernelbrand-owner-token"]
    });
    runtime.extensionHost.mountPackage({
      manifest: {
        manifest_version: "2.0.0",
        extension_id: "test.workspace-model",
        display_name: "Workspace reviewer",
        author: "fixture",
        version: "1",
        carrier_kind: "native_code_plugin",
        facets: [agentModelAdapterFacet.id],
        permissions: {
          read_blackboard_domains: [],
          propose_mutation_domains: [],
          max_audience_scope: "only_owner",
          network_access: false
        }
      },
      activate(scope) {
        scope.contributeFacet(agentModelAdapterFacet, {
          capabilities: { tools: true, structuredOutput: false },
          async *model({ rounds }) {
            if (!rounds.length)
              yield {
                kind: "tool",
                id: "preview",
                name: "workspace.preview_changes",
                input: { changes: [{ kind: "create", path: "notes.txt", content: "Reviewed draft\n" }] }
              };
            else if (rounds.length === 1) {
              const r = rounds[0]!.receipts[0]!.result;
              if (r.status === "failed") throw new Error(r.error);
              yield {
                kind: "tool",
                id: "commit",
                name: "workspace.apply_changes",
                input: { changeSetId: (r.value as { changeSetId: string }).changeSetId }
              };
            } else yield { kind: "delta", text: "Reviewed." };
            yield { kind: "finish" };
          }
        });
      }
    });
    return runtime;
  }
  let runtime = start();
  try {
    let app = createUnifiedDaemonHttpApp(runtime);
    const boot = await (await app.request("/api/studio/bootstrap")).json();
    const plugins = boot.snapshot.studioConfig.ecosystem.plugins as { id: string; enabled: boolean }[];
    expect(
      (
        await app.request("/api/studio/config", {
          method: "POST",
          headers,
          body: JSON.stringify({
            ecosystem: {
              plugins: plugins.map((p) => (p.id === "builtin.workspace-tools" ? { ...p, enabled: true } : p))
            }
          })
        })
      ).status
    ).toBe(200);
    await runtime.reloadExtension("builtin.workspace-tools", "live", {
      workspace_root: workspace,
      enable_write_edit: true
    });
    const turn = await runtime.liveAgent.runScopedTurn({
      sessionId: "review",
      principalId: "owner:local",
      principalTrust: "owner_verified",
      audienceScope: "only_owner",
      inputs: [{ role: "user", content: "Secret prompt for approval fixture" }],
      signal: new AbortController().signal,
      modelPackageId: "test.workspace-model",
      allowsTool: (pkg, name) =>
        pkg === "builtin.workspace-tools" &&
        ["workspace.preview_changes", "workspace.apply_changes"].includes(name)
    });
    expect(turn.action?.stopReason).toBe("suspended_for_approval");
    const id = turn.action!.suspendedCheckpoint!.checkpointId,
      instance = activeApprovalInstanceId(runtime);
    await runtime.close();
    runtime = start();
    await runtime.refreshCapabilities();
    app = createUnifiedDaemonHttpApp(runtime);
    const path = "/api/admin/v1/runtime/approvals/" + encodeURIComponent(id);
    expect((await app.request(path + "/changes?instanceId=" + instance)).status).toBe(401);
    expect(
      (
        await app.request(path + "/changes?instanceId=" + instance + "&target_instance=sandbox:console", {
          headers
        })
      ).status
    ).toBe(404);
    const review = await app.request(path + "/changes?instanceId=" + instance, { headers });
    const content = await review.text();
    expect(review.status, content).toBe(200);
    expect(content).toContain("+Reviewed draft");
    expect(content).not.toContain("Secret prompt");
    expect(existsSync(join(workspace, "notes.txt"))).toBe(false);
    const decision = { method: "POST", headers, body: JSON.stringify({ action: "approve" }) };
    const result = await app.request(path + "?instanceId=" + instance, decision);
    expect(result.status, await result.clone().text()).toBe(200);
    const notes = join(workspace, "notes.txt");
    expect(readFileSync(notes, "utf8")).toBe("Reviewed draft\n");
    writeFileSync(notes, "Updated after approval\n");
    const replay = await app.request(path + "?instanceId=" + instance, decision);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(await result.json());
    expect(readFileSync(notes, "utf8")).toBe("Updated after approval\n");
  } finally {
    await runtime.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
