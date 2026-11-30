import { expect, it, vi } from "vitest";
import { ExtensionCoreHost } from "@kernelbrand/extension-core";
import type { AgentToolDefinition } from "@kernelbrand/protocol";
import { VirtualClock } from "../kernel/virtual-clock.js";
import { CapabilityPolicyGate } from "./capability-gate.js";
import { AuthoritativeStateCoordinator } from "./cognitive-coordinator.js";
import { AgencyTaskWorker } from "./worker-loops.js";

function fixture() {
  const clock = new VirtualClock({ targetInstance: "sandbox:task", initialVirtualTsMs: 100 });
  const events = new Set(["claim"]);
  const coordinator = new AuthoritativeStateCoordinator(clock, {
    getEventById: (id) => events.has(id)
      ? { event_id: id, redacted_at_ts_ms: null, principal_trust: "owner_verified" }
      : undefined,
    saveTurnDecisionTrace() {}
  });
  const worker = new AgencyTaskWorker(coordinator, new CapabilityPolicyGate(), clock, new ExtensionCoreHost());
  worker.startTask({
    task_id: "task",
    goal: "Verify a claim",
    source_event_id: "claim",
    principal: "owner_verified",
    audience_scope: "only_owner",
    capability_risk: "read_only_safe",
    steps: [{ step_title: "Check the source" }]
  });
  return { coordinator, events, worker };
}

it("defers D4 completion pending a committed event after the canonical goal verifier accepts", async () => {
  const { coordinator, events, worker } = fixture();
  const schema = { jsonSchema: {}, parse: (value: unknown) => value };
  const evidenceTool: AgentToolDefinition = {
    name: "verify_claim",
    description: "Read the evidence for this task",
    capabilityRisk: "read_only_safe",
    inputSchema: schema,
    resultSchema: schema,
    execute: () => ({ status: "verified", value: "canonical evidence" }),
    project: () => "summary"
  };
  const optionalTool: AgentToolDefinition = {
    ...evidenceTool,
    name: "optional_check",
    execute: () => { throw new Error("The optional check stopped without a receipt"); }
  };
  const result = await worker.executeToolLoopTask({
    taskId: "task",
    inputs: [],
    allowedTools: [evidenceTool.name, optionalTool.name],
    hostTools: [{ definition: evidenceTool }, { definition: optionalTool }],
    deferCompletion: true,
    verifyGoal: (rounds) => rounds.some(({ receipts }) => receipts.some(({ call, result }) =>
      call.name === "verify_claim" && result.status === "verified" && result.value === "canonical evidence"
    )),
    async *model({ step, rounds }) {
      if (step === 0) {
        yield { kind: "tool", id: "proof", name: "verify_claim", input: {} };
        yield { kind: "tool", id: "optional", name: "optional_check", input: {} };
      } else {
        expect(rounds[0]?.receipts[0]?.result).toEqual({ status: "verified", value: "summary" });
        yield { kind: "delta", text: "Claim verified" };
      }
    }
  });
  expect(result).toMatchObject({ readyToComplete: true, verifiedToolCount: 1, task: { status: "running" } });
  expect(result.report.rounds[0]?.receipts[1]?.result).toEqual({ status: "unverified", value: { execution: "unknown" } });

  expect(worker.completeVerifiedTask("task", "receipt", "Claim verified")).toBe(false);
  expect(coordinator.getSnapshot().D4_COMMITMENTS_TASKS.active_tasks.task?.status).toBe("running");
  events.add("receipt");
  expect(worker.completeVerifiedTask("task", "receipt", "Claim verified")).toBe(true);
  const completed = coordinator.getSnapshot();
  expect(completed.D4_COMMITMENTS_TASKS.active_tasks.task?.status).toBe("completed");
  expect(worker.completeVerifiedTask("task", "receipt", "Claim verified")).toBe(true);
  expect(coordinator.getSnapshot().state_rev).toBe(completed.state_rev);
});

it("leaves a finished but unverified task in review and accepts a substantive text-only result", async () => {
  for (const text of ["", "Substantive answer"]) {
    const { coordinator, worker } = fixture();
    const result = await worker.executeToolLoopTask({
      taskId: "task",
      inputs: [],
      allowedTools: [],
      deferCompletion: true,
      verifyGoal: (rounds) => Boolean(rounds.at(-1)?.text.trim()),
      async *model({ tools }) {
        expect(tools).toEqual([]);
        if (text) yield { kind: "delta", text };
      }
    });
    expect(result.report.stopReason).toBe("finished");
    expect(result.readyToComplete).toBe(Boolean(text));
    expect(result.verifiedToolCount).toBe(0);
    expect(coordinator.getSnapshot().D4_COMMITMENTS_TASKS.active_tasks.task?.status)
      .toBe(text ? "running" : "execution_result_needs_review");
    if (!text) expect(() => worker.resumeInterruptedTask("task")).toThrow("not in a resumable state");
  }
});

it("does not expose a host tool when absent from the task tool allowlist", async () => {
  const { worker } = fixture();
  const schema = { jsonSchema: {}, parse: (value: unknown) => value };
  const execute = vi.fn(() => ({ status: "verified" as const, value: "evidence" }));
  const result = await worker.executeToolLoopTask({
    taskId: "task",
    inputs: [],
    allowedTools: [],
    hostTools: [{ definition: {
      name: "verify_claim", description: "Read task evidence", capabilityRisk: "read_only_safe",
      inputSchema: schema, resultSchema: schema, execute, project: (value) => value
    } }],
    deferCompletion: true,
    verifyGoal: (rounds) => rounds.some((round) => round.receipts.some((receipt) => receipt.result.status === "verified")),
    async *model({ step, tools }) {
      expect(tools).toEqual([]);
      if (step === 0) yield { kind: "tool", id: "disallowed", name: "verify_claim", input: {} };
    }
  });
  expect(result).toMatchObject({ readyToComplete: false, task: { status: "execution_result_needs_review" } });
  expect(execute).not.toHaveBeenCalled();
});
