import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { agentToolProviderFacet, type StepJournalPort } from "@kernelbrand/agent-core";
import { cognitionCapabilityPolicyFacet } from "@kernelbrand/cognition-core";
import { ExtensionCoreHost } from "@kernelbrand/extension-core";
import {
  HandshakeManifestSchema,
  type AgentModelAdapter,
  type AgentToolDefinition,
  type CognitionCapabilityPolicy,
  type SuspendedTurnCheckpoint
} from "@kernelbrand/protocol";
import { createUniversalAgent } from "./index.js";

function diskJournal(path: string): StepJournalPort {
  return {
    appendStep() {},
    loadSteps: () => [],
    saveSuspendedCheckpoint(checkpoint) {
      writeFileSync(path, JSON.stringify(checkpoint), "utf8");
    },
    loadSuspendedCheckpoint(id) {
      if (!existsSync(path)) return;
      const saved = JSON.parse(readFileSync(path, "utf8")) as SuspendedTurnCheckpoint;
      if (saved.checkpointId === id) return saved;
    },
    deleteSuspendedCheckpoint() {
      rmSync(path, { force: true });
    }
  };
}

const observation = {
  sessionId: "public-research",
  eventId: "evt_public_review",
  channelId: "channel.research",
  principalId: "guest:research",
  principalTrust: "stranger",
  audienceScope: "public_all",
  taintLevel: "untrusted_external"
} as const;

const toolSchema = {
  jsonSchema: { type: "string" },
  parse(value: unknown) {
    if (typeof value !== "string") throw new TypeError("Expected a string");
    return value;
  }
};

it.each(["observed", "scoped"] as const)("restores a %s turn from a new runtime's journal", async (mode) => {
  const root = mkdtempSync(join(tmpdir(), "kernelbrand-suspended-turn-"));
  const journalPath = join(root, "checkpoint.json");
  let calls = 0;
  let modelCalls = 0;
  const authorizations: Parameters<CognitionCapabilityPolicy["evaluate"]>[0][] = [];
  const model: AgentModelAdapter["model"] = async function* ({ rounds, tools }) {
    modelCalls++;
    expect(tools.map(tool => tool.name).sort()).toEqual(mode === "scoped" ? ["lookup_review"] : ["lookup_review", "public_extra"]);
    if (!rounds.length) {
      yield { kind: "tool", id: "call_review", name: "lookup_review", input: "draft" };
    } else {
      expect(rounds[0]?.receipts).toMatchObject([{ result: { status: "verified", value: "reviewed" } }]);
      yield { kind: "delta", text: "Review settled." };
    }
    yield { kind: "finish" };
  };
  const profile = { id: "fixture.review.text", version: "1", parse: (text: string) => text };
  const createRuntime = () => {
    const host = new ExtensionCoreHost();
    const mount = (audience: "only_owner" | "public_all") => host.mountPackage({
      manifest: {
        manifest_version: "2.0.0",
        extension_id: `fixture.review.${audience}`,
        version: "1",
        author: "fixture",
        display_name: "Review tools",
        carrier_kind: "native_code_plugin",
        facets: [agentToolProviderFacet.id, cognitionCapabilityPolicyFacet.id],
        permissions: {
          read_blackboard_domains: [],
          propose_mutation_domains: [],
          max_audience_scope: audience,
          network_access: false
        }
      },
      activate(scope) {
        scope.contributeFacet(cognitionCapabilityPolicyFacet, {
          evaluate(input) {
            authorizations.push(input);
            return { decision: "ALLOW" };
          }
        });
        const names = audience === "public_all" ? ["lookup_review", "public_extra"] : ["private_lookup"];
        scope.contributeFacet(agentToolProviderFacet, {
          tools: names.map<AgentToolDefinition>(name => ({
            name,
            description: name,
            capabilityRisk: "read_only_safe" as const,
            requiresApproval: mode === "observed" && name === "lookup_review",
            inputSchema: toolSchema,
            resultSchema: toolSchema,
            execute(call, _signal, context) {
              calls++;
              expect(context).toMatchObject({
                scope: { instanceId: "fixture-review", target: "local", sessionId: observation.sessionId,
                  principalId: observation.principalId, audience: observation.audienceScope },
                runId: expect.any(String), callId: call.id
              });
              return { status: "verified", value: "reviewed" };
            },
            project: value => value
          }))
        });
      }
    });
    mount("public_all");
    mount("only_owner");
    return createUniversalAgent({
      host, stepJournal: diskJournal(journalPath), bypassPerception: true, model,
      toolScopeIdentity: () => ({ instanceId: "fixture-review", target: "local" })
    });
  };

  const original = createRuntime();
  let restored: ReturnType<typeof createRuntime> | undefined;
  try {
    const action = mode === "observed"
      ? (await original.ingest({ ...observation, text: "Review the public draft." })).cycles[0]?.action
      : (await original.runScopedTurn({
          ...observation,
          userText: "Review the public draft.",
          inputs: [{ role: "user", content: "Review the public draft." }],
          signal: new AbortController().signal,
          model,
          profile,
          allowsTool: (_packageId, name) => name === "lookup_review",
          checkToolApproval: () => ({ decision: "suspend_for_approval" })
        })).action;
    expect(action?.stopReason).toBe("suspended_for_approval");
    expect(calls).toBe(0);
    const id = action!.suspendedCheckpoint!.checkpointId;
    const originalJson = readFileSync(journalPath, "utf8");
    const saved = JSON.parse(originalJson) as SuspendedTurnCheckpoint;
    const { sessionId, ...observationFields } = observation;
    expect(saved.recoveryContext).toMatchObject({ sessionId, observation: observationFields, activeTaint: "untrusted_external" });
    expect(saved.recoveryContext).not.toHaveProperty("checkToolApproval");
    expect(saved.recoveryContext).not.toHaveProperty("adapter");
    original.stop();

    restored = createRuntime();
    expect(restored.listSuspendedCheckpoints()).toEqual([]);
    restored.mountChannel(HandshakeManifestSchema.parse({
      protocol_version: "0.1.0",
      channel_id: observation.channelId,
      channel_kind: "webchat",
      display_name: "Public review",
      venue_type: "public_livestream",
      current_audience: { scope: observation.audienceScope, member_count: 5 },
      latency_budget_ms: 800,
      capabilities: { sensors: ["text"], supported_extensions: [], actuators: [], embodiment_surface: null },
      auth_token: "fixture-auth"
    }));
    writeFileSync(journalPath, JSON.stringify({ ...saved, recoveryContext: undefined }), "utf8");
    await expect(restored.resumeSuspendedTurn(id, { action: "approve" })).rejects.toThrow("Invalid suspended turn checkpoint format");
    expect(existsSync(journalPath)).toBe(true);
    expect(calls).toBe(0);

    writeFileSync(journalPath, originalJson, "utf8");
    if (mode === "scoped") {
      await expect(restored.resumeSuspendedTurn(id, { action: "approve" })).rejects.toThrow("requires its request model adapter");
      await expect(restored.resumeSuspendedTurn(id, { action: "approve" }, undefined, { model }))
        .rejects.toThrow("requires output profile fixture.review.text@1");
      expect(readFileSync(journalPath, "utf8")).toBe(originalJson);
    }
    authorizations.length = 0;
    const resumed = await restored.resumeSuspendedTurn(id, { action: "approve" }, undefined,
      mode === "scoped" ? { model, profile } : undefined);
    expect(resumed.action.stopReason).toBe("finished");
    expect(resumed.delivery).toMatchObject({
      mode: "realizer_negotiated",
      dispatch: { status: "dispatched", channelId: observation.channelId, envelope: { correlation_event_id: observation.eventId } }
    });
    expect(authorizations).not.toHaveLength(0);
    expect(authorizations.every(input =>
      input.principalTrust === observation.principalTrust &&
      input.audienceScope === observation.audienceScope &&
      input.triggerTaintLevel === observation.taintLevel
    )).toBe(true);
    const settled = restored.resumeSession(sessionId);
    expect(settled.session).toMatchObject({ sessionId, channelId: observation.channelId, audienceScope: observation.audienceScope });
    expect(settled.lineage).toEqual([expect.objectContaining({
      userText: "Review the public draft.", assistantText: "Review settled.", taintWatermark: observation.taintLevel
    })]);
    expect(restored.sessionGraph.listSessions().map(session => session.sessionId)).toEqual([sessionId]);
    expect(modelCalls).toBe(2);
    expect(calls).toBe(1);
    expect(existsSync(journalPath)).toBe(false);
    await expect(restored.resumeSuspendedTurn(id, { action: "approve" })).rejects.toThrow("Unknown suspended turn checkpoint");
  } finally {
    if (original.agentCore.isActive) original.stop();
    restored?.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
