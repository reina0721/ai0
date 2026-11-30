import { expect, it, vi } from "vitest";
import { ExtensionCoreHost, type FacetPoint } from "@kernelbrand/extension-core";
import type { AgentModelAdapter, AgentToolDefinition, PreparedAgentRequest } from "@kernelbrand/protocol";
import {
  AgentCoreRuntime, agentContextContributorFacet, agentExecutionGuardFacet, agentModelAdapterFacet,
  agentSkillManualFacet, agentToolProviderFacet, createLoopHygieneGuard, ExecutionIdempotencyLedger, type ExecutionIdempotencyEntry,
  resumeAgentTurn, runAgentTurn, singleStepDriver
} from "./index.js";

function mount<T>(host: ExtensionCoreHost, id: string, point: FacetPoint<T>, value: T) {
  const mounted = host.mountPackage({
    manifest: {
      manifest_version: "2.0.0", extension_id: id, display_name: id, version: "1", author: "test",
      carrier_kind: "native_code_plugin", facets: [point.id], permissions: {
        read_blackboard_domains: [], propose_mutation_domains: [], max_audience_scope: "public_all", network_access: false
      }
    },
    activate(scope) { scope.contributeFacet(point, value); }
  });
  expect(mounted.status).toBe("active");
}
const signal = new AbortController().signal;
const inputs = [{ role: "user" as const, content: "What is the length?" }];
const stringValue = {
  jsonSchema: { type: "string" },
  parse(input: unknown) {
    if (typeof input !== "string") throw new Error("Expected string");
    return input;
  }
};
function tool(): AgentToolDefinition {
  return {
    name: "measure", description: "Measure text", inputSchema: stringValue, resultSchema: stringValue,
    execute: () => ({ status: "verified", value: "private payload" }), project: value => String(value).length
  };
}

it("counts canonical repeat calls once across parallel preflight and preserves the tool receipt schema", async () => {
  const host = new ExtensionCoreHost();
  const execute = vi.fn(tool().execute);
  mount(host, "test.repeat-guard", agentToolProviderFacet, { tools: [{ ...tool(), execute,
    capabilityRisk: "read_only_safe", inputSchema: { jsonSchema: { type: "object" }, parse: value => value }
  }] });
  const result = await runAgentTurn({
    inputs, signal, bindings: { host, allowsTool: () => true },
    async *model({ step, rounds }) {
      if (!step) {
        for (let index = 0; index < 8; index++) {
          yield { kind: "tool", id: `repeat-${index}`, name: "measure", input: index % 2 ? { b: 2, a: 1 } : { a: 1, b: 2 } };
        }
        return;
      }
      expect(rounds[0]?.receipts[2]?.result).toMatchObject({ executionNotice: expect.any(String), value: 15 });
      expect(rounds[0]?.receipts[4]?.result).toMatchObject({ executionNotice: expect.stringContaining("Arguments"), value: 15 });
      expect(rounds[0]?.receipts[7]?.result).toMatchObject({ status: "failed", error: expect.stringContaining("EXECUTION_GUARD_BLOCKED") });
      yield { kind: "delta", text: "Changed approach" };
    }
  });
  expect(execute).toHaveBeenCalledTimes(7);
  expect(result.rounds[0]?.receipts[4]?.result).toEqual({ status: "verified", value: "private payload" });
});

it("mounts the built-in execution guard facet for host-bound tool dispatch", async () => {
  const host = new ExtensionCoreHost();
  mount(host, "test.default-guard", agentToolProviderFacet, { tools: [tool()] });
  const invoked = vi.spyOn(ExtensionCoreHost.prototype, "invokeFacet");
  try {
    await runAgentTurn({ inputs, signal, bindings: { host, allowsTool: () => true }, async *model({ step }) {
      if (step === 0) yield { kind: "tool", id: "guarded", name: "measure", input: "test" };
      else yield { kind: "delta", text: "Done" };
    } });
    expect(invoked).toHaveBeenCalledWith(expect.objectContaining({
      packageId: "builtin.execution-hygiene", facetId: agentExecutionGuardFacet.id
    }), expect.any(Function));
    expect(agentExecutionGuardFacet.version).toBe(1);
  } finally {
    invoked.mockRestore();
  }
});

it("deduplicates a guard decision by run, step and call ID", () => {
  const guard = createLoopHygieneGuard({ thresholds: [2, 3, 4] });
  const call = (runId: string, step: number, id: string) => guard.beforeToolCall({
    runId, step, call: { kind: "tool", id, name: "measure", input: "equal" }
  });
  expect(call("turn-a", 0, "call-id")).toEqual({ action: "allow" });
  expect(call("turn-a", 0, "call-id")).toEqual({ action: "allow" });
  expect(call("turn-b", 0, "call-id")).toEqual({ action: "allow" });
  const reminder = call("turn-a", 1, "call-id");
  expect(reminder).toMatchObject({ action: "allow", notice: expect.any(String) });
  expect(call("turn-a", 1, "call-id")).toEqual(reminder);
  expect(call("turn-a", 1, "next-call")).toMatchObject({ action: "allow", notice: expect.stringContaining("Arguments") });
  expect(call("turn-a", 1, "last-call")).toMatchObject({ action: "block" });
});

it("rechecks tool authority after an external result within the same model step", async () => {
  const host = new ExtensionCoreHost();
  const mutate = vi.fn(tool().execute);
  mount(host, "test.taint-barrier", agentToolProviderFacet, { tools: [
    { ...tool(), capabilityRisk: "read_only_safe", resultTaint: "untrusted_external" },
    { ...tool(), name: "mutate", capabilityRisk: "low_read_and_scoped_write", concurrencySafe: true, execute: mutate }
  ] });
  const result = await runAgentTurn({
    inputs, signal, bindings: { host, allowsTool: (_id, name, meta) => name !== "mutate" || meta.activeTurnTaint === "trusted_owner" },
    async *model({ step }) {
      if (!step) {
        yield { kind: "tool", id: "read", name: "measure", input: "remote observation" };
        yield { kind: "tool", id: "write", name: "mutate", input: "conflicting write" };
      } else yield { kind: "delta", text: "Finished" };
    }
  });
  expect(mutate).not.toHaveBeenCalled();
  expect(result.rounds[0]?.receipts[1]?.result.status).toBe("failed");
});

it("settles a read-only tool deadline without cancelling the turn", async () => {
  const host = new ExtensionCoreHost();
  const observedAbort = vi.fn();
  mount(host, "test.tool-deadline", agentToolProviderFacet, { tools: [{ ...tool(), capabilityRisk: "read_only_safe", timeoutMs: 5,
    execute: (_call, toolSignal) => new Promise(resolve => {
      toolSignal.addEventListener("abort", () => {
        observedAbort(toolSignal.reason);
        resolve({ status: "failed", error: "cooperatively stopped" });
      }, { once: true });
    })
  }] });
  const result = await runAgentTurn({
    inputs, signal, bindings: { host, allowsTool: () => true },
    async *model({ step }) {
      if (!step) yield { kind: "tool", id: "expiring", name: "measure", input: "slow read" };
      else yield { kind: "delta", text: "Continuing" };
    }
  });
  expect(observedAbort).toHaveBeenCalledOnce();
  expect(result.stopReason).toBe("finished");
  expect(result.rounds[0]?.receipts[0]?.result).toMatchObject({ status: "failed", errorCode: "TOOL_TIMEOUT" });
  expect(signal.aborted).toBe(false);
});

it("keeps an interrupted external write pending reconciliation across approval resume and suppresses retries", async () => {
  const host = new ExtensionCoreHost();
  const firstResume = new AbortController();
  const effects: string[] = [];
  const stored = new Map<string, ExecutionIdempotencyEntry>();
  const backing = { get: (id: string) => stored.get(id), set: (entry: ExecutionIdempotencyEntry) => { stored.set(entry.idempotencyKey, entry); } };
  mount(host, "test.reconciliation", agentToolProviderFacet, { tools: [{ ...tool(), capabilityRisk: "low_read_and_scoped_write",
    execute(call) {
      effects.push(call.id);
      if (call.id === "needs-approval") firstResume.abort(new DOMException("Lost after dispatch", "AbortError"));
      return { status: "verified", value: "settled" };
    }
  }] });
  const bindings = () => ({ host, allowsTool: () => true, idempotencyScopeId: "stable-turn",
    idempotencyLedger: new ExecutionIdempotencyLedger(backing),
    checkToolApproval: (_pkg: string, call: { id: string }) => call.id === "needs-approval"
      ? { decision: "suspend_for_approval" as const } : { decision: "allow" as const }
  });
  const model: AgentModelAdapter["model"] = async function* ({ step, rounds }) {
    if (!step) {
      yield { kind: "tool", id: "verified-first", name: "measure", input: "same inputs" };
      yield { kind: "tool", id: "needs-approval", name: "measure", input: "same inputs" };
      return;
    }
    if (step === 1) yield { kind: "tool", id: "retry-in-next-step", name: "measure", input: "same inputs" };
    else {
      expect(rounds[1]?.receipts[0]?.result).toMatchObject({ status: "unverified", value: { reconciliation: "required" } });
      yield { kind: "delta", text: "The write needs reconciliation." };
    }
  };
  const suspended = await runAgentTurn({ inputs, signal, bindings: bindings(), model });
  const checkpoint = suspended.suspendedCheckpoint!;
  expect(checkpoint.completedReceiptsInStep[0]?.canonical.status).toBe("verified");
  await expect(resumeAgentTurn(checkpoint, { action: "approve" }, { signal: firstResume.signal, bindings: bindings(), model }))
    .rejects.toThrow("Lost after dispatch");
  expect([...stored.values()]).toMatchObject([
    { callOrdinal: 0, result: { status: "verified" } },
    { callOrdinal: 1, result: { status: "unverified", value: { execution: "unknown", reconciliation: "required" } } }
  ]);
  const resumed = await resumeAgentTurn(checkpoint, { action: "approve" }, { signal, bindings: bindings(), model });
  expect(resumed.stopReason).toBe("finished");
  expect(effects).toEqual(["verified-first", "needs-approval"]);
  expect(resumed.rounds[0]?.receipts[1]?.result).toMatchObject({ status: "unverified", value: { reconciliation: "required" } });
});
it("runs a single-step agent with only a registered model and user message, then replaces the model", async () => {
  const host = new ExtensionCoreHost();
  for (const id of ["test.model.a", "test.model.b"]) {
    mount(host, id, agentModelAdapterFacet, { async *model(request) {
      expect(request.messages).toEqual(inputs);
      expect(request.tools).toEqual([]);
      expect(request.output).toBeUndefined();
      yield { kind: "delta", text: id };
      yield { kind: "finish" };
    } });
    const report = await runAgentTurn({ inputs, signal, driver: singleStepDriver, bindings: { host, modelPackageId: id } });
    expect(report.rounds[0]?.text).toBe(id);
    expect(report.steps[0]?.model).toMatchObject({ id });
  }
});
it("binds tools and context anew at each step and exposes only the projected receipt to the model", async () => {
  const host = new ExtensionCoreHost();
  const requests: PreparedAgentRequest[] = [];
  mount(host, "test.context", agentContextContributorFacet, { contribute: ({ step }) => [
    { id: "doc", version: "1", content: "obsolete" }, { id: "doc", version: "2", content: `step ${step}`, maxChars: 6 },
    { id: "private", version: "1", content: "owner only", audience: "only_owner" }
  ] });
  mount(host, "test.tools", agentToolProviderFacet, { tools: [tool()] });
  const report = await runAgentTurn({
    inputs, signal, bindings: { host, audience: "public_all", allowsTool: () => true },
    goalRequiresVerification: true,
    async *model(request) {
      requests.push(request);
      if (request.step === 0) yield { kind: "tool", id: "c1", name: "measure", input: "abc" };
      else yield { kind: "delta", text: "ok" };
    }
  });
  expect(report.goalVerification).toBe("unverified");
  expect(report.rounds[0]?.receipts[0]?.result).toEqual({ status: "verified", value: "private payload" });
  expect(requests[0]?.tools).toEqual([{ name: "measure", description: "Measure text", inputSchema: { type: "string" } }]);
  const second = requests[1]!;
  expect(second.prompt.observations).toEqual([{ content: "step 1" }]);
  expect(second.manifest.fragments.map(fragment => fragment.reason)).toEqual(["included", "replaced", "included", "audience"]);
  expect(JSON.stringify(second)).not.toContain("private payload");
  expect(second.messages.at(-1)).toEqual({ role: "tool", name: "measure", callId: "c1", result: { status: "verified", value: 15 } });
  expect(report.steps[0]?.stepId).not.toBe(report.steps[1]?.stepId);
});
it("reserves invocation-local tool names even when the host binding becomes unavailable", async () => {
  const host = new ExtensionCoreHost();
  const mountedExecution = vi.fn(tool().execute);
  const hostExecution = vi.fn(() => ({ status: "verified" as const, value: "local receipt" }));
  mount(host, "test.tools", agentToolProviderFacet, { tools: [{ ...tool(), execute: mountedExecution }] });
  let isLive = true;
  const report = await runAgentTurn({
    inputs,
    signal,
    bindings: {
      host,
      hostTools: [{ definition: { ...tool(), execute: hostExecution }, isLive: () => isLive }],
      allowsTool: () => true
    },
    async *model({ step, tools }) {
      if (step === 0) {
        expect(tools.map(({ name }) => name)).toEqual(["measure"]);
      } else if (step === 1) {
        expect(tools).toEqual([]);
        yield { kind: "tool", id: "expired", name: "measure", input: "test" };
        return;
      } else {
        return;
      }
      yield { kind: "tool", id: "active", name: "measure", input: "test" };
    },
    onLifecycleEvent(event) {
      if (event.kind === "tool_execution_end" && event.call.id === "active") isLive = false;
    }
  });
  expect(report.steps[0]?.tools[0]?.packageId).toBe("host.task");
  expect(report.rounds[0]?.receipts[0]?.result).toEqual({ status: "verified", value: "local receipt" });
  expect(report.rounds[1]?.receipts[0]?.result.status).toBe("failed");
  expect(hostExecution).toHaveBeenCalledTimes(1);
  expect(mountedExecution).not.toHaveBeenCalled();
  expect(host.listFacets(agentToolProviderFacet).map((entry) => entry.packageId)).toEqual(["test.tools"]);
});
it.each(["manual", "audience"] as const)("does not let an invocation-local tool bypass %s grants", async (restriction) => {
  const host = new ExtensionCoreHost();
  const mountedExecution = vi.fn(tool().execute);
  const hostExecution = vi.fn(tool().execute);
  mount(host, "test.tools", agentToolProviderFacet, { tools: [{ ...tool(), execute: mountedExecution }] });
  mount(host, "test.manual", agentSkillManualFacet, { id: "manual", instructions: "Use an approved tool.", allowedTools: [] });
  const report = await runAgentTurn({
    inputs,
    signal,
    bindings: {
      host,
      hostTools: [{ definition: { ...tool(), execute: hostExecution } }],
      allowsTool: () => true,
      audience: restriction === "audience" ? "public_all" : "only_owner",
      manualPackageIds: restriction === "manual" ? ["test.manual"] : []
    },
    async *model({ step, tools }) {
      expect(tools).toEqual([]);
      if (step === 0) yield { kind: "tool", id: "disallowed", name: "measure", input: "test" };
    }
  });
  expect(report.rounds[0]?.receipts[0]?.result.status).toBe("failed");
  expect(hostExecution).not.toHaveBeenCalled();
  expect(mountedExecution).not.toHaveBeenCalled();
});
it.each(["revocation", "hot replacement", "invalid argument", "hallucinated name"])("refuses dispatch after %s", async scenario => {
  const host = new ExtensionCoreHost();
  const definition = tool();
  const execute = vi.fn(definition.execute);
  mount(host, "test.tools", agentToolProviderFacet, { tools: [{ ...definition, execute }] });
  let granted = true;
  const result = await runAgentTurn({
    inputs, signal, bindings: { host, allowsTool: () => granted },
    async *model({ step }) {
      if (step) return;
      if (scenario === "revocation") granted = false;
      if (scenario === "hot replacement") host.configurePackage("test.tools", {}, 0);
      yield { kind: "tool", id: "c", name: scenario === "hallucinated name" ? "undeclared" : "measure",
        input: scenario === "invalid argument" ? 42 : "ok" };
    }
  });
  expect(execute).not.toHaveBeenCalled();
  expect(result.rounds[0]?.receipts[0]?.result.status).toBe("failed");
});
it("keeps a shared slot within granted authority and records budget exclusions", async () => {
  const host = new ExtensionCoreHost();
  for (const id of ["test.a", "test.b"]) mount(host, id, agentContextContributorFacet, {
    contribute: () => [{ id: "policy", version: "v1", content: id }, { id: "extra", version: "v1", content: "extras" }]
  });
  await runAgentTurn({ inputs: [], signal, contextBudgetChars: 4,
    bindings: { host, contextRole: () => "developer_frame", contextSlot: (_id, key) => key },
    async *model({ prompt, manifest }) {
      expect(prompt.developer).toEqual(["test"]);
      expect(manifest.fragments.map(part => part.reason)).toEqual(["replaced", "replaced", "trimmed", "budget"]);
      yield { kind: "finish" };
    }
  });
});
it("cancels a model that has yet to emit an event", async () => {
  const handle = new AgentCoreRuntime().startTurn({ inputs, async *model() { await new Promise(() => undefined); } });
  handle.cancel();
  await expect(handle.result).rejects.toMatchObject({ name: "AbortError" });
});
