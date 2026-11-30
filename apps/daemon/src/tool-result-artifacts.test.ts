import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentToolProviderFacet } from "@kernelbrand/agent-core";
import type { AgentModelAdapter, AgentToolResult } from "@kernelbrand/protocol";
import { defineExtensionPackage } from "@kernelbrand/sdk";
import { writeExtensionRuntimeConfig } from "@kernelbrand/storage";
import { expect, it } from "vitest";
import { createDefaultDaemonRuntime } from "./index.js";

const owner: { sessionId: string; principalId: string; principalTrust: "owner_verified"; audienceScope: "only_owner" } = {
  sessionId: "session:artifact-fixture",
  principalId: "owner:local",
  principalTrust: "owner_verified",
  audienceScope: "only_owner"
};
const eventId = "evt_artifact_source";
const artifactTool = "fixture.large_result";
const reader = "agent.read_tool_result";
const visible = "😺é漢!".repeat(4000);

it("retains projected UTF-8 output across daemon restarts and revokes transitive access after hard forget", async () => {
  const directory = mkdtempSync(join(tmpdir(), "kernelbrand-artifact-e2e-"));
  const instanceDir = join(directory, "artifact.agent");
  const ownerMasterToken = "artifact-e2e-owner";
  const create = () => createDefaultDaemonRuntime({ instanceDir, ownerMasterToken });
  let runtime = create();
  const signal = new AbortController().signal;
  const input = { role: "user", content: "Read the public portion of the fixture" } as const;
  try {
    runtime.extensionHost.mountPackage(defineExtensionPackage({
      manifest: {
        extension_id: "fixture.artifact",
        version: "1",
        author: "fixture",
        display_name: "Artifact fixture",
        carrier_kind: "native_code_plugin",
        facets: [agentToolProviderFacet.id],
        permissions: {
          read_blackboard_domains: [], propose_mutation_domains: [],
          max_audience_scope: "only_owner", network_access: false
        }
      },
      activate(scope) {
        scope.contributeFacet(agentToolProviderFacet, { tools: [{
          name: artifactTool,
          description: "Read the fixture.",
          capabilityRisk: "read_only_safe",
          resultTaint: "untrusted_external",
          inputSchema: { jsonSchema: { type: "object" }, parse: value => value },
          resultSchema: { jsonSchema: { type: "object" }, parse: value => value },
          execute: () => ({ status: "verified", value: { visible, hidden: "fixture-secret-data" } }),
          project: () => visible
        }] });
      }
    }));
    const catalog = await runtime.liveAgent.runScopedTurn({
      ...owner, inputs: [{ ...input, provenanceRefs: { memoryIds: ["mem_fixture_dependency"] } }], eventId, signal,
      runId: "fixture-artifact-run",
      allowsTool: (_packageId, tool) => tool === artifactTool,
      async *model({ rounds }) {
        if (!rounds.length) {
          yield { kind: "tool", name: artifactTool, id: "first-call", input: {} };
          yield { kind: "tool", name: artifactTool, id: "second-call", input: {} };
        }
        yield { kind: "finish" };
      }
    });
    expect(catalog.action?.stopReason).toBe("finished");
    const [first, second] = runtime.storage.listToolResultArtifacts().sort((a, b) => a.callId.localeCompare(b.callId));
    expect(first).toMatchObject({
      callId: "first-call", runId: "fixture-artifact-run", fullContent: visible, taint: "untrusted_external",
      provenanceRefs: { eventIds: [eventId], memoryIds: ["mem_fixture_dependency"] }
    });
    expect(first!.artifactId).not.toBe(second!.artifactId);
    expect(JSON.stringify(first)).not.toContain("fixture-secret-data");
    const artifactId = first!.artifactId;

    runtime.close();
    runtime = create();
    const read = async (scope = owner, mode: "live" | "sandbox" = "live") => {
      const parts: string[] = [];
      let result: AgentToolResult | undefined;
      const model: AgentModelAdapter["model"] = async function* ({ step, rounds, tools }) {
        result = rounds.at(-1)?.receipts[0]?.result;
        const page = result?.status === "verified" ? result.value as { content: string; nextCursor: string | null } : undefined;
        if (page) parts.push(page.content);
        if (step === 0 || page?.nextCursor) {
          if (scope.sessionId === owner.sessionId && mode === "live" && runtime.storage.getToolResultArtifact(artifactId)) {
            expect(tools.map(tool => tool.name)).toContain(reader);
          }
          const pageInput = page?.nextCursor ? { cursor: page.nextCursor } : {};
          yield { kind: "tool", name: reader, id: `read-${step}`, input: { artifactId, ...pageInput } };
        }
        yield { kind: "finish" };
      };
      await runtime.selectTarget(mode).agent.runScopedTurn({ ...scope, inputs: [input], signal, model, maxSteps: 32 });
      return { parts, result };
    };
    const permitted = await read();
    expect(permitted.parts.join("")).toBe(visible);
    expect(permitted.parts.length).toBeGreaterThan(1);
    expect(permitted.result).toMatchObject({ status: "verified", resultTaint: "untrusted_external" });
    expect((await read({ ...owner, sessionId: "session:other" })).result?.status).toBe("failed");
    expect((await read(owner, "sandbox")).result?.status).toBe("failed");

    const forgotten = await runtime.adminServer.handleRequest({
      method: "POST", path: "/api/admin/v1/memory/hard-forget",
      headers: { "x-kernelbrand-owner-token": ownerMasterToken }, body: { target_event_ids: [eventId] }
    });
    expect(forgotten.status).toBe(200);
    expect(runtime.storage.getToolResultArtifact(artifactId)).toBeUndefined();
    expect(runtime.storage.saveToolResultArtifact(first!)).toBe(false);
    expect((await read()).result?.status).toBe("failed");
  } finally {
    runtime.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("pages both output streams from a non-zero workspace command after Owner approval", async () => {
  const directory = mkdtempSync(join(tmpdir(), "kernelbrand-command-artifact-"));
  const instanceDir = join(directory, "command.agent");
  const workspace = join(directory, "workspace");
  mkdirSync(workspace);
  writeExtensionRuntimeConfig(instanceDir, "builtin.workspace-tools", {
    workspace_root: workspace, enable_command_execution: true
  }, { facets: ["agent.tool_provider", "perception.source", "console.config_schema"], enabled: true });
  const runtime = createDefaultDaemonRuntime({ instanceDir, ownerMasterToken: "command-artifact-owner" });
  const signal = new AbortController().signal;
  const stdout = "compiler_error ".repeat(3000);
  const command = 'node -e "process.stdout.write(\'compiler_error \'.repeat(3000));process.stderr.write(\'experimental warning\');process.exitCode=1"';
  const parts: string[] = [];
  let reference: { artifactId: string; previewText: string } | undefined;
  const commandModel: AgentModelAdapter["model"] = async function* ({ rounds }) {
    if (!rounds.length) {
      yield { kind: "tool", name: "workspace.run_command", id: "command", input: { command } };
    } else {
      const prior = rounds.at(-1)?.receipts[0]?.result;
      if (prior?.status !== "verified") throw new Error("Missing model-projected command result");
      reference = prior.value as { artifactId: string; previewText: string };
      yield { kind: "delta", text: "Command settled." };
    }
    yield { kind: "finish" };
  };
  try {
    await runtime.refreshCapabilities();
    const initial = await runtime.liveAgent.runScopedTurn({
      ...owner, inputs: [{ role: "user", content: "Run the command and read its complete report." }],
      signal, model: commandModel, maxSteps: 4,
      allowsTool: (_, name) => name === "workspace.run_command",
      checkToolApproval: () => ({ decision: "suspend_for_approval", reason: "Test requires Owner approval" })
    });
    expect(initial.action?.stopReason).toBe("suspended_for_approval");
    const resumed = await runtime.liveAgent.resumeSuspendedTurn(initial.action!.suspendedCheckpoint!.checkpointId, { action: "approve" }, signal);
    expect(resumed.action.stopReason).toBe("finished");
    expect(reference?.previewText).toContain('"exitCode":1');
    const artifactId = reference!.artifactId;
    await runtime.liveAgent.runScopedTurn({
      ...owner, inputs: [{ role: "user", content: "Read every page of the command report." }], signal, maxSteps: 24,
      allowsTool: (_, name) => name === reader,
      async *model({ step, rounds }) {
        const result = rounds.at(-1)?.receipts[0]?.result;
        if (result?.status === "failed" || result?.status === "unverified") throw new Error("Missing command artifact page");
        const page = result?.value as { content: string; nextCursor: string | null } | undefined;
        if (page) parts.push(page.content);
        if (!page || page.nextCursor) {
          yield { kind: "tool", name: reader, id: "page-" + step, input: {
            artifactId, ...(page?.nextCursor ? { cursor: page.nextCursor } : {})
          } };
        }
        yield { kind: "finish" };
      }
    });
    expect(parts.length).toBeGreaterThan(1);
    expect(JSON.parse(parts.join(""))).toMatchObject({
      exitCode: 1, stdout, stderr: "experimental warning", stdoutDroppedBytes: 0, stderrDroppedBytes: 0
    });
  } finally {
    await runtime.close();
    rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
  }
});
