import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PendingApprovalsPage } from "@kernelbrand/protocol";
import { agentModelAdapterFacet, agentToolProviderFacet } from "@kernelbrand/sdk";
import { expect, it } from "vitest";
import { createDefaultDaemonRuntime, createUnifiedDaemonHttpApp } from "./index.js";
import { activeApprovalInstanceId } from "./pending-approvals.js";

it("lists sandbox approvals across restarts and isolates live and separate archives", async () => {
  const root = mkdtempSync(join(tmpdir(), "kernelbrand-approvals-list-"));
  const token = "approval-owner-token";
  const firstInstance = join(root, "first.agent");
  const secondInstance = join(root, "second.agent");
  const executedInputs: unknown[] = [];
  function start() {
    const runtime = createDefaultDaemonRuntime({
      instanceDir: firstInstance,
      builtinPluginsDir: join(root, "plugins"),
      ownerMasterToken: token
    });
    runtime.sandboxExtensionHost.mountPackage({
      manifest: {
        manifest_version: "2.0.0",
        extension_id: "test.approval",
        display_name: "Approval fixture",
        author: "fixture",
        version: "1",
        carrier_kind: "native_code_plugin",
        facets: [agentModelAdapterFacet.id, agentToolProviderFacet.id],
        permissions: { read_blackboard_domains: [], propose_mutation_domains: [], max_audience_scope: "only_owner", network_access: false }
      },
      activate(scope) {
        scope.contributeFacet(agentModelAdapterFacet, {
          capabilities: { tools: true, structuredOutput: false },
          async *model({ rounds }) {
            if (rounds.length === 0) yield { kind: "tool", id: "approval", name: "confirm_fixture", input: { draft: "private draft" } };
            else yield { kind: "delta", text: "Settled." };
            yield { kind: "finish" };
          }
        });
        scope.contributeFacet(agentToolProviderFacet, { tools: [{
          name: "confirm_fixture",
          description: "Confirm fixture",
          capabilityRisk: "read_only_safe",
          requiresApproval: true,
          inputSchema: { jsonSchema: { type: "object" }, parse: value => value },
          resultSchema: { jsonSchema: { type: "object" }, parse: value => value },
          execute(call) {
            executedInputs.push(call.input);
            return { status: "verified", value: {} };
          },
          project: value => value
        }] });
      }
    });
    return runtime;
  }
  let runtime = start();
  try {
    const tick = await createUnifiedDaemonHttpApp(runtime).request("/api/admin/v1/clock/advance", {
      method: "POST", headers: { "x-kernelbrand-owner-token": token, "content-type": "application/json" },
      body: JSON.stringify({ target_instance: "sandbox:console", hours: 2, mode: "hibernation" })
    });
    expect(tick.status).toBe(200);
    const sandboxTime = runtime.sandboxClock.nowMs();
    const hibernation = runtime.sandboxClock.getHibernationIntervals();
    expect(hibernation).toHaveLength(1);
    const suspended = [];
    for (const sessionId of ["first", "second", "second"]) {
      const result = await runtime.sandboxAgent.runScopedTurn({
        sessionId,
        principalId: "owner:local",
        principalTrust: "owner_verified",
        audienceScope: "only_owner",
        inputs: [{ role: "user", content: "private prompt" }],
        signal: new AbortController().signal,
        modelPackageId: "test.approval",
        allowsTool: (_packageId, name) => name === "confirm_fixture"
      });
      expect(result.action?.stopReason).toBe("suspended_for_approval");
      suspended.push(result.action!.suspendedCheckpoint!.checkpointId);
    }
    runtime.close();
    runtime = start();
    expect(runtime.sandboxClock.nowMs()).toBe(sandboxTime);
    expect(runtime.sandboxClock.getHibernationIntervals()).toEqual(hibernation);
    const app = createUnifiedDaemonHttpApp(runtime);
    const headers = { "x-kernelbrand-owner-token": token, "content-type": "application/json" };
    const endpoint = "/api/admin/v1/runtime/approvals";
    const selectedTarget = "target_instance=sandbox%3Aconsole";
    const firstInstanceId = activeApprovalInstanceId(runtime);
    const read = (query = selectedTarget) => app.request(`${endpoint}?${query}`, { headers });
    const decide = (id: string, query: string, input: unknown) => app.request(`${endpoint}/${encodeURIComponent(id)}?${query}`, {
      method: "POST", headers, body: JSON.stringify(input)
    });
    expect((await app.request(endpoint)).status).toBe(401);
    expect(await (await read("target_instance=live")).json()).toEqual({ approvals: [], total: 0 });
    expect((await decide(suspended[0]!, "target_instance=live", { action: "approve" })).status).toBe(404);
    const filter = `${selectedTarget}&sessionId=second&limit=1&instanceId=${encodeURIComponent(firstInstanceId)}`;
    const firstPage: PendingApprovalsPage = await (await read(filter)).json();
    expect(firstPage.approvals).toEqual([{
      checkpointId: expect.any(String), sessionId: "second", toolName: "confirm_fixture", createdAtMs: sandboxTime
    }]);
    expect(JSON.stringify(firstPage)).not.toContain("private");
    expect(firstPage.nextCursor).toBeDefined();
    expect(firstPage.total).toBe(2);
    const secondPage: PendingApprovalsPage = await (await read(`${filter}&cursor=${firstPage.nextCursor}`)).json();
    expect(secondPage.nextCursor).toBeUndefined();
    expect(secondPage.total).toBe(2);
    expect([firstPage.approvals[0]!.checkpointId, secondPage.approvals[0]!.checkpointId].sort()).toEqual(suspended.slice(1).sort());
    expect((await read(`${selectedTarget}&cursor=${firstPage.nextCursor}`)).status).toBe(400);

    runtime.activateInstanceDirectory(secondInstance);
    expect(runtime.sandboxClock.getHibernationIntervals()).toEqual([]);
    expect(await (await read()).json()).toEqual({ approvals: [], total: 0 });
    expect((await read(filter)).status).toBe(404);
    expect((await decide(suspended[0]!, selectedTarget, { action: "approve" })).status).toBe(404);
    runtime.activateInstanceDirectory(firstInstance);
    expect(runtime.sandboxClock.nowMs()).toBe(sandboxTime);

    const rejected = await decide(suspended[0]!, selectedTarget, { action: "reject", reason: "No" });
    expect(rejected.status, await rejected.clone().text()).toBe(200);
    const approved = await decide(suspended[1]!, selectedTarget, { action: "approve", modifiedInput: { draft: "approved" } });
    expect(approved.status, await approved.clone().text()).toBe(200);
    expect(executedInputs).toEqual([{ draft: "approved" }]);
    expect(await (await read()).json()).toEqual({ total: 1, approvals: [{
      checkpointId: suspended[2], sessionId: "second", toolName: "confirm_fixture", createdAtMs: expect.any(Number)
    }] });
    const repeated = await decide(suspended[1]!, selectedTarget, { action: "approve", modifiedInput: { draft: "approved" } });
    expect(repeated.status).toBe(200);
    expect(await repeated.json()).toEqual(await approved.json());
    expect((await decide(suspended[1]!, selectedTarget, { action: "approve" })).status).toBe(409);
    expect(executedInputs).toEqual([{ draft: "approved" }]);
  } finally {
    runtime.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);
