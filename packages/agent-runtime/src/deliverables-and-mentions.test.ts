import { expect, it, vi } from "vitest";
import { ExtensionCoreHost } from "@kernelbrand/extension-core";
import { AgentCore, agentToolProviderFacet, type AgentOptions, type AgentRunResult, type StepJournalPort } from "@kernelbrand/agent-core";
import type { AgentToolScope, PreparedAgentRequest, SuspendedTurnCheckpoint, WorkspaceEvidencePort } from "@kernelbrand/protocol";
import { TurnDeliverables } from "./subsystems/deliverables.js";

it("revalidates the provider before sending an admitted file mention and scopes registration to the active run", async () => {
  const host = new ExtensionCoreHost();
  const scope: AgentToolScope = {
    instanceId: "one",
    target: "live",
    sessionId: "s",
    principalId: "owner",
    principalTrust: "owner_verified",
    audience: "only_owner"
  };
  const port: WorkspaceEvidencePort = {
    mentions: async () => [
      { role: "untrusted_observation", content: "private note", source: "workspace.file_mention" }
    ],
    snapshot: async () => ({ rootId: "workspace", partial: false, files: [] }),
    inspect: vi.fn(async () => ({ path: "note", sha256: "digest", byteLength: 12 })),
    compare: vi.fn(async () => ({ changes: [], partial: false }))
  };
  host.mountPackage({
    manifest: {
      manifest_version: "2.0.0",
      extension_id: "builtin.workspace-tools",
      display_name: "workspace",
      version: "1",
      author: "test",
      carrier_kind: "native_code_plugin",
      permissions: {
        read_blackboard_domains: [],
        propose_mutation_domains: [],
        max_audience_scope: "only_owner",
        network_access: false
      },
      facets: [agentToolProviderFacet.id]
    },
    activate(s) {
      s.contributeFacet(agentToolProviderFacet, { tools: [], workspaceEvidence: () => port });
    }
  });
  const service = new TurnDeliverables();
  let allowed = true;
  const options: AgentOptions = {
    runId: "r",
    signal: new AbortController().signal,
    inputs: [{role:"user",content:"@note"}],
    bindings: { host, toolScope: scope, audience: "only_owner", allowsTool: () => allowed }
  };
  const report: AgentRunResult = {
    rounds: [],
    steps: [],
    stopReason: "finished",
    goalVerification: "not_applicable"
  };
  try {
    const result = await service.run("@note", options, async (prepared) => {
      expect(prepared.inputs).toContainEqual(
        expect.objectContaining({ content: "private note", role: "untrusted_observation" })
      );
      const call = { kind: "tool" as const, id: "1", name: "agent.present_deliverable", input: { path: "note" } };
      expect(
        await service.tool.execute(call, options.signal, {
          audience: "only_owner",
          scope: { ...scope, sessionId: "other" },
          runId: "r"
        })
      ).toMatchObject({ status: "failed" });
      allowed = false;
      expect(prepared.historyCanSend?.()).toBe(false);
      expect(
        await service.tool.execute(call, options.signal, { audience: "only_owner", scope, runId: "r" })
      ).toMatchObject({ status: "failed" });
      return report;
    });
    expect(result.deliverables).toBeUndefined();
    expect(port.compare).not.toHaveBeenCalled();
    expect(port.inspect).not.toHaveBeenCalled();
  } finally {
    await host.dispose();
  }
});

const owner: AgentToolScope = {
  instanceId: "one", target: "live", sessionId: "s", principalId: "owner", principalTrust: "owner_verified", audience: "only_owner"
};
const originalDigest = "a".repeat(64);
const changedDigest = "b".repeat(64);
const presented = { path: "file", sha256: originalDigest, byteLength: 4 };
const mention = {
  role: "untrusted_observation" as const, source: "workspace.file_mention", version: originalDigest,
  content: JSON.stringify({ path: "file", startLine: 1, content: "data" })
};
const emptyReport = (): AgentRunResult => ({ rounds: [], steps: [], stopReason: "finished", goalVerification: "not_applicable" });
const standardCheckpoint = (): SuspendedTurnCheckpoint => ({
  checkpointId: "cp", runId: "r", step: 0, reason: "test", inputs: [], rounds: [],
  projectedRounds: [], completedReceiptsInStep: [], remainingCallsInStep: [], partialStepText: "",
  blockedCall: { kind: "tool", id: "blocked", name: "test.blocked", input: {} }
});

function mountWorkspace(host: ExtensionCoreHost, port: () => WorkspaceEvidencePort): void {
  host.mountPackage({
    manifest: {
      manifest_version: "2.0.0", extension_id: "builtin.workspace-tools", display_name: "workspace", version: "1",
      author: "test", carrier_kind: "native_code_plugin",
      permissions: { read_blackboard_domains: [], propose_mutation_domains: [], max_audience_scope: "only_owner", network_access: false },
      facets: [agentToolProviderFacet.id]
    },
    activate(s) { s.contributeFacet(agentToolProviderFacet, { tools: [], workspaceEvidence: port }); }
  });
}

function optionsFor(host: ExtensionCoreHost): AgentOptions {
  return {
    runId: "r", inputs: [{ role: "user", content: "Read @file" }], signal: new AbortController().signal,
    bindings: { host, toolScope: owner, audience: owner.audience, allowsTool: () => true }
  };
}

function workspacePort(rootId = "original", rootDigest = "original-physical"): WorkspaceEvidencePort {
  return {
    rootId, rootDigest, mentions: async () => [mention],
    snapshot: async () => ({ rootId, rootDigest, partial: false, files: [] }),
    inspect: async () => presented,
    compare: async () => ({ changes: [], partial: false })
  };
}

it.each(["mentions", "snapshot"] as const)("pins the generation before awaiting workspace %s", async operation => {
  const host = new ExtensionCoreHost();
  const service = new TurnDeliverables();
  const port = workspacePort();
  let unblock!: () => void;
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const release = new Promise<void>(resolve => { unblock = resolve; });
  const hold = async () => { entered(); await release; };
  mountWorkspace(host, () => ({
    ...port,
    mentions: async (...args) => { if (operation === "mentions") await hold(); return port.mentions(...args); },
    snapshot: async (...args) => { if (operation === "snapshot") await hold(); return port.snapshot(...args); }
  }));
  const execute = vi.fn(async () => emptyReport());
  try {
    const run = service.run("@file", optionsFor(host), execute);
    await waiting;
    expect(host.unmountPackage("builtin.workspace-tools")).toBe(true);
    mountWorkspace(host, () => workspacePort("new", "new-physical"));
    unblock();
    await expect(run).rejects.toThrow("Workspace read permission expired");
    expect(execute).not.toHaveBeenCalled();
    await expect(service.run("@file", optionsFor(host), execute)).resolves.toMatchObject({ stopReason: "finished" });
    expect(execute).toHaveBeenCalledOnce();
  } finally { unblock(); await host.dispose(); }
});

it("rejects a rebound root or stale mention digest before resuming a model and accepts correct legacy records", async () => {
  const host = new ExtensionCoreHost();
  const service = new TurnDeliverables();
  let currentRoot = "original";
  let currentRootDigest = "original-physical";
  let currentDigest = originalDigest;
  mountWorkspace(host, () => ({
    ...workspacePort(currentRoot, currentRootDigest),
    inspect: async () => ({ ...presented, sha256: currentDigest }),
    isCurrent: mentions => !mentions?.some(file => file.sha256 !== currentDigest)
  }));
  const core = new AgentCore({ host });
  let changeBeforeTransport = false;
  const send = vi.fn(async () => new Response(null, { status: 200 }));
  const model = vi.fn(async function* (request: PreparedAgentRequest) {
    if (changeBeforeTransport) {
      currentDigest = changedDigest;
      await request.wrapFetch!("fixture", send)("https://fixture.invalid/");
    }
    yield { kind: "delta", text: "Continued." } as const;
  });
  const base = standardCheckpoint();
  const checkpoint = { ...base, inputs: [mention],
    workspaceBaseline: { rootId: "original", rootDigest: "original-physical", partial: false, files: [] } };
  const run = (saved: SuspendedTurnCheckpoint, beforeModel?: () => void) => service.run("", {
    ...optionsFor(host), inputs: saved.inputs, adapter: { model, capabilities: { tools: true, structuredOutput: false } }
  }, prepared => {
    beforeModel?.();
    return core.resumeTurn(saved, { action: "reject" }, prepared);
  }, saved);
  try {
    currentRoot = "new";
    await expect(run(checkpoint)).rejects.toMatchObject({ code: "SUSPENDED_TURN_DEPENDENCY_UNAVAILABLE" });
    currentRoot = "original";
    currentRootDigest = "new-physical";
    await expect(run(checkpoint)).rejects.toMatchObject({ code: "SUSPENDED_TURN_DEPENDENCY_UNAVAILABLE" });
    currentRootDigest = "original-physical";
    currentDigest = changedDigest;
    await expect(run(checkpoint)).rejects.toMatchObject({ code: "SUSPENDED_TURN_DEPENDENCY_UNAVAILABLE" });
    currentDigest = originalDigest;
    await expect(run(checkpoint, () => { currentDigest = changedDigest; }))
      .rejects.toMatchObject({ code: "SUSPENDED_TURN_DEPENDENCY_UNAVAILABLE" });
    expect(model).not.toHaveBeenCalled();
    currentDigest = originalDigest;
    changeBeforeTransport = true;
    await expect(run(checkpoint)).rejects.toMatchObject({ code: "SUSPENDED_TURN_DEPENDENCY_UNAVAILABLE" });
    expect(model).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    currentDigest = originalDigest;
    changeBeforeTransport = false;
    const legacyMention = { ...checkpoint, workspaceBaseline: { rootId: "original", files: [], partial: false } };
    await expect(run(legacyMention)).resolves.toMatchObject({ stopReason: "finished" });
    await expect(run({ ...legacyMention, inputs: [{ ...mention, version: undefined }] }))
      .rejects.toMatchObject({ code: "SUSPENDED_TURN_DEPENDENCY_UNAVAILABLE" });
    host.unmountPackage("builtin.workspace-tools");
    await expect(run(base)).resolves.toMatchObject({ stopReason: "finished" });
    expect(model).toHaveBeenCalledTimes(3);
  } finally { core.dispose(); await host.dispose(); }
});

it("keeps active deliverables isolated on each scope coordinate and binds prototype-backed journal callbacks", async () => {
  const host = new ExtensionCoreHost();
  const service = new TurnDeliverables();
  const inspect = vi.fn(async () => presented);
  mountWorkspace(host, () => ({ ...workspacePort(), inspect }));
  class Journal implements StepJournalPort {
    #checkpoint?: SuspendedTurnCheckpoint;
    #result?: AgentRunResult;
    #claimed = false;
    appendStep() {}
    loadSteps() { return []; }
    saveSuspendedCheckpoint(cp: SuspendedTurnCheckpoint) { this.#checkpoint = cp; }
    loadSuspendedCheckpoint() { return this.#checkpoint; }
    claimSuspendedCheckpoint() { if (this.#claimed) return false; this.#claimed = true; return true; }
    releaseSuspendedCheckpoint() { this.#claimed = false; }
    deleteSuspendedCheckpoint() { this.#checkpoint = undefined; }
    saveSuspendedResult(_id: string, value: AgentRunResult) { this.#result = value; }
    loadSuspendedResult() { return this.#result; }
  }
  const journal = new Journal();
  const options = { ...optionsFor(host), stepJournal: journal };
  options.bindings!.allowsTool = (_id, _name, meta) => meta.activeTurnTaint === "trusted_owner";
  const call = { kind: "tool" as const, id: "present", name: "agent.present_deliverable", input: { path: "file" } };
  const execute = (scope: AgentToolScope, runId = "r", audience: AgentToolScope["audience"] = "only_owner", activeTurnTaint: "trusted_owner" | "untrusted_external" = "trusted_owner") =>
    service.tool.execute(call, options.signal, { scope, runId, audience, activeTurnTaint });
  try {
    await service.run("@file", options, async prepared => {
      for (const foreign of [{ ...owner, instanceId: "two" }, { ...owner, target: "sandbox" as const }, { ...owner, sessionId: "other" },
        { ...owner, principalId: "other" }, { ...owner, principalTrust: "stranger" as const }, { ...owner, audience: "public_all" as const }]) {
        expect(await execute(foreign)).toMatchObject({ status: "failed" });
      }
      expect(await execute(owner, "other")).toMatchObject({ status: "failed" });
      expect(await execute(owner, "r", "public_all")).toMatchObject({ status: "failed" });
      expect(await execute(owner, "r", "only_owner", "untrusted_external")).toMatchObject({ status: "failed" });
      expect(await execute(owner)).toMatchObject({ status: "verified", value: presented });
      expect(inspect).toHaveBeenCalledOnce();
      const wrapped = prepared.stepJournal!;
      const checkpoint = standardCheckpoint();
      expect(wrapped.loadSteps("r")).toEqual([]);
      wrapped.saveSuspendedCheckpoint?.(checkpoint);
      expect(wrapped.loadSuspendedCheckpoint?.("cp")?.workspaceBaseline).toMatchObject({ rootId: "original", rootDigest: "original-physical" });
      expect(wrapped.claimSuspendedCheckpoint?.("cp", { action: "reject" })).toBe(true);
      expect(wrapped.claimSuspendedCheckpoint?.("cp", { action: "reject" })).toBe(false);
      wrapped.releaseSuspendedCheckpoint?.("cp");
      expect(wrapped.claimSuspendedCheckpoint?.("cp", { action: "reject" })).toBe(true);
      wrapped.saveSuspendedResult?.("cp", emptyReport());
      expect(wrapped.loadSuspendedResult?.("cp")).toEqual(emptyReport());
      wrapped.deleteSuspendedCheckpoint?.("cp");
      expect(journal.loadSuspendedCheckpoint()).toBeUndefined();
      return emptyReport();
    });
    expect(await execute(owner)).toMatchObject({ status: "failed" });
  } finally { await host.dispose(); }
});
