import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentModelAdapterFacet, agentToolProviderFacet } from "@kernelbrand/sdk";
import { readInstanceArchiveConfig } from "@kernelbrand/storage";
import { expect, it, vi } from "vitest";
import { createDefaultDaemonRuntime, createUnifiedDaemonHttpApp } from "./index.js";
import { updateStudioConfig } from "./studio-config.js";

it("authenticates the exact signed bytes, matches signed fields and keeps webhook sessions read-only across replay", async () => {
  const root = mkdtempSync(join(tmpdir(), "kernelbrand-webhook-"));
  const owner = "webhook-test-owner";
  const packageId = "fixture.webhook";
  const runtime = createDefaultDaemonRuntime({ instanceDir: join(root, "webhook.agent"), ownerMasterToken: owner });
  const executeRead = vi.fn(() => ({ status: "verified" as const, value: "Build status" }));
  const executeWrite = vi.fn(() => ({ status: "verified" as const, value: "Never called" }));
  const inputSchema = { jsonSchema: { type: "object" }, parse: (value: unknown) => value };
  let modelSteps = 0;
  runtime.extensionHost.mountPackage({
    manifest: { manifest_version: "2.0.0", extension_id: packageId, version: "1", author: "test", display_name: "Webhook fixture",
      carrier_kind: "native_code_plugin", facets: [agentModelAdapterFacet.id, agentToolProviderFacet.id], permissions: {
        read_blackboard_domains: [], propose_mutation_domains: [], max_audience_scope: "only_owner", network_access: false
      } },
    activate(scope) {
      scope.contributeFacet(agentModelAdapterFacet, { capabilities: { tools: true, structuredOutput: false },
        async *model({ messages, tools, step }) {
          modelSteps++;
          expect(messages).toContainEqual({ role: "developer_frame", content: "Summarize successful CI runs" });
          expect(tools.map(tool => tool.name)).toEqual(["fixture.read_build"]);
          if (messages.some(message => message.role === "untrusted_observation" && String(message.content).includes("over budget"))) {
            yield { kind: "tool", name: "fixture.read_build", id: "over-budget", input: {} };
            yield { kind: "finish", usage: { inputTokens: 8, outputTokens: 3, totalTokens: 11 } };
            return;
          }
          expect(messages).toContainEqual({ role: "untrusted_observation", content: '{"build":{"status":"success"},"notes":"外部输入"}' });
          if (step === 0) {
            yield { kind: "tool", name: "fixture.read_build", id: "safe", input: {} };
            yield { kind: "tool", name: "fixture.write_build", id: "unsafe", input: {} };
          } else {
            expect(messages).toEqual(expect.arrayContaining([expect.objectContaining({ role: "tool", callId: "unsafe", result: expect.objectContaining({ status: "failed" }) })]));
            yield { kind: "delta", text: "Read-only webhook processing completed." };
          }
          yield { kind: "finish" };
        }
      });
      scope.contributeFacet(agentToolProviderFacet, { tools: [
        { name: "fixture.read_build", description: "Read build status", capabilityRisk: "read_only_safe", inputSchema, resultSchema: inputSchema, project: value => value, execute: executeRead },
        { name: "fixture.write_build", description: "Change build status", capabilityRisk: "high_side_effect_privileged", inputSchema, resultSchema: inputSchema, project: value => value, execute: executeWrite }
      ] });
    }
  });

  const secret = "fixture-webhook-signing-secret";
  const path = "/protocol/v0/webhooks/ci";
  const admin = "/api/admin/v1/runtime/webhooks";
  const sign = (body: string) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  try {
    const app = createUnifiedDaemonHttpApp(runtime);
    const config = await app.request(admin, { method: "POST", headers: { "x-kernelbrand-owner-token": owner, "content-type": "application/json" }, body: JSON.stringify({
      source: { id: "ci", keyId: "secret-v1", instanceId: readInstanceArchiveConfig(runtime.instanceDir).manifest.instance_id,
        prompt: "Summarize successful CI runs", modelPackageId: packageId, matches: [{ path: ["build", "status"], equals: "success" }],
        allowedTools: [{ packageId, name: "fixture.read_build" }, { packageId, name: "fixture.write_build" }] }, secret
    }) });
    expect(config.status, await config.clone().text()).toBe(200);
    expect(await config.text()).not.toContain(secret);
    expect((await app.request(admin)).status).toBe(401);
    const raw = '{\n  "build": { "status": "success" }, "notes": "外部输入"\n}';
    const post = (body: string, signature: string) => app.request(path, { method: "POST", headers: { "x-hub-signature-256": signature }, body });
    expect((await post(JSON.stringify(JSON.parse(raw)), sign(raw))).status).toBe(401);
    expect((await post("not JSON", sign(raw))).status).toBe(401);
    expect((await post("not JSON", sign("not JSON"))).status).toBe(400);
    const ignored = '{"build":{"status":"failed"}}';
    expect(await (await post(ignored, sign(ignored))).json()).toEqual({ status: "ignored" });
    const response = await post(raw, sign(raw));
    expect(response.status, await response.clone().text()).toBe(202);
    const accepted = await response.json();
    expect(accepted).toMatchObject({ status: "accepted", sessionId: expect.stringMatching(/^session:webhook:ci:/u) });
    expect(runtime.liveAgent.sessionGraph.getSession(accepted.sessionId)).toBeDefined();
    expect(await (await post(raw, sign(raw))).json()).toEqual({ status: "duplicate", sessionId: accepted.sessionId });
    expect(modelSteps).toBe(2);
    updateStudioConfig(runtime, { agentStudio: { maxRunTokens: 10 } });
    const overBudget = '{"build":{"status":"success"},"notes":"over budget"}';
    expect(await (await post(overBudget, sign(overBudget))).json()).toMatchObject({ status: "accepted" });
    expect(modelSteps).toBe(3);
    expect(executeRead).toHaveBeenCalledOnce();
    expect(executeWrite).not.toHaveBeenCalled();
  } finally {
    await runtime.close();
    rmSync(root, { recursive: true, force: true });
  }
});
