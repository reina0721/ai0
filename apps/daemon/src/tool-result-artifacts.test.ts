import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentToolProviderFacet } from "@ai0/agent-core";
import type { AgentModelAdapter, AgentToolResult } from "@ai0/protocol";
import { defineExtensionPackage } from "@ai0/sdk";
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
  const directory = mkdtempSync(join(tmpdir(), "ai0-artifact-e2e-"));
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
      headers: { "x-ai0-owner-token": ownerMasterToken }, body: { target_event_ids: [eventId] }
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
