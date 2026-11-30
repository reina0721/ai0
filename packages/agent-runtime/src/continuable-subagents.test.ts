import { agentModelAdapterFacet, agentSkillManualFacet, agentSubagentProfileFacet, agentToolProviderFacet } from "@kernelbrand/agent-core";
import type { SessionBranchRecord, SessionCheckpointNode, SessionGraphStoragePort } from "@kernelbrand/cognition-core";
import { ExtensionCoreHost } from "@kernelbrand/extension-core";
import type { AgentModelAdapter, AgentToolResult, BackgroundSubagentRecord, SubagentDelegationResult } from "@kernelbrand/protocol";
import { expect, it } from "vitest";
import { createUniversalAgent } from "./index.js";

const permissions = {
  read_blackboard_domains: [], propose_mutation_domains: [], max_audience_scope: "only_owner" as const, network_access: false
};
const owner = { sessionId: "parent-session", principalId: "owner:local", principalTrust: "owner_verified" as const, audience: "only_owner" as const };

function storage(): SessionGraphStoragePort {
  const sessions = new Map<string, SessionBranchRecord>();
  const checkpoints = new Map<string, SessionCheckpointNode>();
  return {
    saveSession: value => { sessions.set(value.sessionId, structuredClone(value)); },
    getSession: id => sessions.get(id), listSessions: () => [...sessions.values()],
    saveCheckpoint: value => { checkpoints.set(value.checkpointId, structuredClone(value)); },
    getCheckpoint: id => checkpoints.get(id),
    listCheckpointsForSession: id => [...checkpoints.values()].filter(checkpoint => checkpoint.sessionId === id)
  };
}

function value<T>(result: AgentToolResult | undefined): T {
  if (result?.status !== "verified") throw new Error(JSON.stringify(result));
  return result.value as T;
}

it("scopes skill discovery and activation to a delegated package grant", async () => {
  const host = new ExtensionCoreHost();
  for (const slug of ["allowed", "denied"]) {
    host.mountPackage({
      manifest: { manifest_version: "2.0.0", extension_id: "fixture." + slug, version: "1", author: "fixture",
        display_name: slug, carrier_kind: "markdown_skill_manual", facets: [agentSkillManualFacet.id], permissions },
      activate(scope) {
        scope.contributeFacet(agentSkillManualFacet, { id: slug, slug, instructions: "Instructions for " + slug, allowedTools: [] });
      }
    });
  }
  const parse = { jsonSchema: { type: "object" }, parse: (input: unknown) => input };
  host.mountPackage({
    manifest: { manifest_version: "2.0.0", extension_id: "fixture.read", version: "1", author: "fixture",
      display_name: "Read", carrier_kind: "native_code_plugin", facets: [agentToolProviderFacet.id], permissions },
    activate(scope) {
      scope.contributeFacet(agentToolProviderFacet, { tools: [{
        name: "fixture.read", description: "Read fixture", capabilityRisk: "read_only_safe", inputSchema: parse, resultSchema: parse,
        execute: () => ({ status: "verified", value: {} }), project: result => result
      }] });
    }
  });
  const runtime = createUniversalAgent({ host, enableIntrinsicTools: true, adapter: {
    capabilities: { tools: true, structuredOutput: false },
    async *model(request) {
      const child = request.prompt.users.at(-1) === "Inspect available skills.";
      const receipts = request.rounds.flatMap(round => round.receipts);
      const tools = request.tools.map(tool => tool.name);
      if (!child) {
        expect(tools).toContain("fixture.read");
        if (!receipts.length) {
          yield { kind: "tool", id: "delegate-skills", name: "agent.delegate_subagent", input: {
            task: "Inspect available skills.", allowedPackages: ["runtime.intrinsic", "fixture.allowed", "fixture.read"]
          } };
        } else {
          expect(receipts[0]?.result, JSON.stringify(receipts[0]?.result)).toMatchObject({ status: "verified", value: { summary: "Child checked." } });
          yield { kind: "delta", text: "Parent checked." };
        }
        return;
      }
      if (!receipts.length) {
        expect(tools).toContain("fixture.read");
        yield { kind: "tool", id: "child-skills", name: "agent.list_skills", input: {} };
      } else if (receipts.length === 1) {
        expect(receipts[0]?.result).toMatchObject({ status: "verified", value: { count: 1, skills: [{ packageId: "fixture.allowed" }] } });
        yield { kind: "tool", id: "child-denied", name: "agent.activate_skill", input: { packageId: "fixture.denied" } };
      } else if (receipts.length === 2) {
        expect(receipts[1]?.result).toMatchObject({ status: "failed" });
        yield { kind: "tool", id: "child-allowed", name: "agent.activate_skill", input: { packageId: "fixture.allowed" } };
      } else {
        expect(receipts[2]?.result).toMatchObject({ status: "verified" });
        expect(tools).not.toContain("fixture.read");
        expect(request.prompt.observations).toContainEqual({ content: "Instructions for allowed" });
        yield { kind: "delta", text: "Child checked." };
      }
    }
  } });
  try {
    const turn = await runtime.runScopedTurn({ ...owner, audienceScope: "only_owner", inputs: [{ role: "user", content: "Delegate" }],
      signal: new AbortController().signal, allowsTool: () => true });
    expect(turn.delivery?.text).toBe("Parent checked.");
  } finally { runtime.stop(); await runtime.drainSubagents(); await host.dispose(); }
});

it("cold-resumes both mailbox and synchronous delegated turns under the original direct-parent scope", async () => {
  const database = storage();
  let resumeId: string | undefined;
  let profileCalls = 0;
  const parentModel: AgentModelAdapter["model"] = async function* ({ rounds }) {
    if (rounds.length) { yield { kind: "delta", text: "Parent done" }; return; }
    yield { kind: "tool", id: "delegate", name: "agent.delegate_subagent",
      input: { task: resumeId ? "Continue the original task" : "Remember fixture-83", ...(resumeId ? { resumeSubagentId: resumeId } : { profileId: "verifier", maxDepth: 1 }) } };
  };
  function boot() {
    const host = new ExtensionCoreHost();
    host.mountPackage({
      manifest: { manifest_version: "2.0.0", extension_id: "fixture.verifier", version: "1", author: "fixture",
        display_name: "Verifier", carrier_kind: "native_code_plugin", facets: [agentModelAdapterFacet.id, agentSubagentProfileFacet.id], permissions },
      activate(scope) {
        scope.contributeFacet(agentSubagentProfileFacet, {
          id: "verifier", developerInstructions: "Check the evidence.", modelPackageId: "fixture.verifier",
          maxSteps: 3, maxDepth: 1, outputSchema: { type: "object", required: ["key"], properties: { key: { type: "string" } }, additionalProperties: false }
        });
        scope.contributeFacet(agentModelAdapterFacet, { capabilities: { tools: true, structuredOutput: false }, async *model({ messages, tools }) {
          profileCalls++;
          expect(messages).toContainEqual({ role: "developer_frame", content: "Check the evidence." });
          expect(tools.map(tool => tool.name)).toContain("agent.list_skills");
          expect(tools.map(tool => tool.name)).not.toContain("agent.delegate_subagent");
          expect(messages).toContainEqual({ role: profileCalls > 1 ? "untrusted_observation" : "user", content: "Remember fixture-83" });
          if (profileCalls > 1) {
            expect(messages).toContainEqual(expect.objectContaining({ role: "assistant", content: '{"key":"fixture-83"}' }));
          }
          yield { kind: "delta", text: '{"key":"fixture-83"}' };
        } });
      }
    });
    const runtime = createUniversalAgent({ host, sessionStorage: database, adapter: { model: parentModel, capabilities: { tools: true, structuredOutput: false } },
      toolScopeIdentity: () => ({ instanceId: "fixture-persistent-agent", target: "local" }),
      enableIntrinsicTools: true, bypassExpression: true });
    return { runtime, async close() { runtime.stop(); await runtime.drainSubagents(); await host.dispose(); } };
  }
  let agent = boot();
  const runParent = async () => {
    const turn = await agent.runtime.runScopedTurn({ ...owner, audienceScope: "only_owner", inputs: [{ role: "user", content: "Delegate" }],
      signal: new AbortController().signal, allowsTool: () => true });
    return value<SubagentDelegationResult>(turn.action?.rounds[0]?.receipts[0]?.result);
  };
  try {
    const first = await runParent();
    expect(first).toMatchObject({ subagentId: expect.any(String), structuredOutput: { key: "fixture-83" } });
    resumeId = first.subagentId;
    await agent.close();
    agent = boot();
    const scope = agent.runtime.createToolScope(owner);
    expect(agent.runtime.sessionGraph.getSession(resumeId)).toMatchObject({ parentSessionId: scope.sessionId });
    for (const foreign of [{ ...scope, sessionId: "other" }, { ...scope, instanceId: "other" },
      { ...scope, audience: "public_all" as const }, { ...scope, principalId: "other" }]) {
      expect(agent.runtime.getBackgroundSubagent(foreign, resumeId)).toBeUndefined();
      expect(() => agent.runtime.sendSubagentMessage(foreign, resumeId!, "No access")).toThrow("SUBAGENT_NOT_FOUND");
    }
    expect(await runParent()).toMatchObject({ subagentId: resumeId, structuredOutput: { key: "fixture-83" } });
    expect(agent.runtime.sendSubagentMessage(scope, resumeId, "Follow up asynchronously").status).toBe("running");
    await expect.poll(() => agent.runtime.getBackgroundSubagent(scope, resumeId!)?.status).toBe("completed");
    const record: BackgroundSubagentRecord | undefined = agent.runtime.getBackgroundSubagent(scope, resumeId);
    expect(record?.outbox).toHaveLength(3);
    expect(agent.runtime.sessionGraph.getCheckpointLineage(resumeId)).toHaveLength(3);
    expect(profileCalls).toBe(3);
  } finally { await agent.close(); }
});

it("shares token limits with synchronous delegates and reports later background usage on the scoped record", async () => {
  const host = new ExtensionCoreHost();
  const parentUsage = { inputTokens: 7, outputTokens: 3, totalTokens: 10, cachedInputTokens: 2 };
  const childUsage = { inputTokens: 6, outputTokens: 4, totalTokens: 10, cachedInputTokens: 5 };
  const finalUsage = { inputTokens: 2, outputTokens: 1, totalTokens: 3 };
  let release!: () => void;
  const released = new Promise<void>(done => { release = done; });
  const model: AgentModelAdapter["model"] = async function* ({ messages, rounds }) {
    const current = messages.findLast(message => message.role === "user");
    const task = current?.role === "user" ? current.content : undefined;
    if (task === "foreground child" || task === "background child") {
      if (task === "background child") await released;
      yield { kind: "delta", text: "Child done" };
      yield { kind: "finish", usage: childUsage };
      return;
    }
    if (!rounds.length) {
      const background = task === "background parent";
      yield { kind: "tool", id: "delegate", name: background ? "agent.spawn_background_subagent" : "agent.delegate_subagent",
        input: { task: background ? "background child" : "foreground child" } };
      yield { kind: "finish", usage: parentUsage };
      return;
    }
    yield { kind: "delta", text: "Parent done" };
    yield { kind: "finish", usage: finalUsage };
  };
  const runtime = createUniversalAgent({ host, adapter: { model, capabilities: { tools: true, structuredOutput: false } },
    enableIntrinsicTools: true, bypassExpression: true });
  const run = async (content: string, maxRunTokens: number) => (await runtime.runScopedTurn({
    ...owner, audienceScope: "only_owner", inputs: [{ role: "user", content }],
    signal: new AbortController().signal, allowsTool: () => true, maxRunTokens
  })).action!;
  try {
    const complete = await run("foreground parent", 25);
    expect(complete).toMatchObject({ stopReason: "finished", usage: { inputTokens: 15, outputTokens: 8, totalTokens: 23, cachedInputTokens: 7 } });
    expect(value<SubagentDelegationResult>(complete.rounds[0]?.receipts[0]?.result)).toMatchObject({ stopReason: "finished", usage: childUsage });

    const stopped = await run("foreground parent", 19);
    expect(stopped).toMatchObject({ stopReason: "budget_exceeded", usage: { inputTokens: 13, outputTokens: 7, totalTokens: 20, cachedInputTokens: 7 } });
    expect(stopped.rounds[0]?.receipts[0]?.result).toMatchObject({ status: "unverified", value: { stopReason: "budget_exceeded", usage: childUsage } });

    const background = await run("background parent", 25);
    expect(background).toMatchObject({ stopReason: "finished", usage: { totalTokens: 13 } });
    const record = value<BackgroundSubagentRecord>(background.rounds[0]?.receipts[0]?.result);
    const scope = runtime.createToolScope(owner);
    expect(runtime.getBackgroundSubagent(scope, record.subagentId)?.status).toBe("running");
    release();
    await expect.poll(() => runtime.getBackgroundSubagent(scope, record.subagentId)).toMatchObject({
      status: "completed", result: { subagentId: record.subagentId, usage: childUsage }
    });
    expect(background.usage?.totalTokens).toBe(13);
  } finally { release(); runtime.stop(); await runtime.drainSubagents(); await host.dispose(); }
});

it("rejects invalid structured output and prevents nested profiles from exceeding the original depth limit", async () => {
  const host = new ExtensionCoreHost();
  host.mountPackage({
    manifest: { manifest_version: "2.0.0", extension_id: "fixture.policy", version: "1", author: "fixture", display_name: "Policy",
      carrier_kind: "native_code_plugin", facets: [agentToolProviderFacet.id], permissions },
    activate() {}
  });
  const seen: string[] = [];
  const model: AgentModelAdapter["model"] = async function* ({ messages, tools, rounds }) {
    const task = messages.findLast(message => message.role === "user" && typeof message.content === "string");
    if (rounds.length) { yield { kind: "delta", text: "Done" }; return; }
    if (task?.role !== "user") return;
    const names = tools.map(tool => tool.name);
    if (task.content === "root") {
      yield { kind: "tool", id: "branch", name: "agent.delegate_subagent", input: { task: "child", maxDepth: 2 } };
      yield { kind: "tool", id: "bad", name: "agent.delegate_subagent",
        input: { task: "bad schema", outputSchema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } }, maxSteps: 1 } };
    } else if (task.content === "child") {
      expect(names).toContain("agent.delegate_subagent");
      yield { kind: "tool", id: "grandchild", name: "agent.delegate_subagent", input: { task: "grandchild", maxDepth: 8 } };
    } else if (task.content === "grandchild") {
      expect(names).not.toContain("agent.delegate_subagent");
      expect(names).toContain("agent.list_skills");
      seen.push("grandchild");
      yield { kind: "tool", id: "child-plan", name: "agent.update_plan", input: {
        goal: "Private child plan", steps: [{ stepId: "child", title: "Finish the leaf", status: "completed" }]
      } };
    } else {
      yield { kind: "delta", text: '{"ok":"invalid"}' };
    }
  };
  const runtime = createUniversalAgent({ host, enableIntrinsicTools: true, bypassExpression: true,
    adapter: { model, capabilities: { tools: true, structuredOutput: false } } });
  try {
    const out = await runtime.runScopedTurn({ ...owner, audienceScope: "only_owner", inputs: [{ role: "user", content: "root" }],
      signal: new AbortController().signal, allowsTool: () => true });
    expect(out.action?.rounds[0]?.receipts, JSON.stringify(out.action?.rounds[0]?.receipts)).toMatchObject([
      { call: { id: "branch" }, result: { status: "verified" } },
      { call: { id: "bad" }, result: { status: "failed", error: "SUBAGENT_OUTPUT_SCHEMA_MISMATCH" } }
    ]);
    expect(seen).toEqual(["grandchild"]);
    expect(runtime.getActivePlan()).toBeNull();
  } finally { runtime.stop(); await runtime.drainSubagents(); await host.dispose(); }
});
