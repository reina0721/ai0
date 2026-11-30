import { agentContextContributorFacet, agentToolProviderFacet } from "@kernelbrand/agent-core";
import { VirtualClock } from "@kernelbrand/cognition-core";
import { ExtensionCoreHost } from "@kernelbrand/extension-core";
import { perceptionFilterFacet, type DebounceInputEvent } from "@kernelbrand/perception-core";
import type { AgentToolScope, PreparedAgentRequest } from "@kernelbrand/protocol";
import { expect, it } from "vitest";
import { createUniversalAgent } from "./index.js";

const schema = { jsonSchema: { type: "object" }, parse: (value: unknown) => value };
const owner = { principalId: "owner:local", principalTrust: "owner_verified" as const, audience: "only_owner" as const };
const fragment = "Fixture workspace instructions";
const jobName = "fixture archive read";

function createHost(execute: (scope: AgentToolScope, name: "read" | "write") => void = () => undefined) {
  const host = new ExtensionCoreHost();
  host.mountPackage({
    manifest: {
      manifest_version: "2.0.0", extension_id: "fixture.dual_speed", version: "1", author: "test",
      display_name: "Dual speed fixture", carrier_kind: "native_code_plugin",
      facets: [agentContextContributorFacet.id, agentToolProviderFacet.id, perceptionFilterFacet.id],
      permissions: { read_blackboard_domains: [], propose_mutation_domains: [], max_audience_scope: "only_owner", network_access: false }
    },
    activate(scope) {
      const pending = new Map<string, DebounceInputEvent>();
      scope.contributeFacet(perceptionFilterFacet, {
        supportsScopedDebounce: true,
        onEvent(event) {
          pending.set(event.debounceScope!, event);
          return { kind: "hold" };
        },
        flushDue(nowMs) {
          const due: DebounceInputEvent[] = [];
          for (const [id, event] of pending) {
            if (nowMs <= (event.virtual_ts_ms ?? 0) + 100) continue;
            due.push(event);
            pending.delete(id);
          }
          return due;
        }
      });
      scope.contributeFacet(agentContextContributorFacet, {
        contribute({ scope }) { return scope ? [{ id: "fixture-root", version: "1", content: fragment }] : []; }
      });
      scope.contributeFacet(agentToolProviderFacet, {
        tools: [
          {
            name: "task_read", description: "Read an external source", capabilityRisk: "read_only_safe",
            inputSchema: schema, resultSchema: schema, resultTaint: "untrusted_external",
            execute(_call, _signal, context) {
              execute(context!.scope!, "read");
              return { status: "verified", value: { external: true } };
            },
            project: value => value
          },
          {
            name: "task_write", description: "Start a fixture job", capabilityRisk: "high_side_effect_privileged",
            inputSchema: schema, resultSchema: schema,
            async execute(_call, _signal, context) {
              execute(context!.scope!, "write");
              expect(context?.backgroundJobs).toBeDefined();
              return { status: "verified", value: context?.backgroundJobs?.start({
                name: jobName, async run() { return { exitCode: 0 }; }
              }) };
            },
            project: value => value
          }
        ]
      });
    }
  });
  return host;
}

const contextRole = (_package: string, candidate?: { id: string }) =>
  candidate?.id === "fixture-root" ? "developer_frame" as const : "untrusted_observation" as const;

it("keeps W1 history, grants and owned notifications through production debounce without advertising writes", async () => {
  const host = createHost();
  const requests: PreparedAgentRequest[] = [];
  const runtime = createUniversalAgent({
    host, clock: new VirtualClock({ targetInstance: "sandbox:fixture", initialVirtualTsMs: 0 }),
    toolRoutingMode: "dual_speed_w1_w2", contextRole, bypassExpression: true,
    async *model(request) {
      requests.push(request);
      if (request.prompt.users.at(-1) === "Check repeated reads" && !request.rounds.length) {
        for (let index = 0; index < 8; index++) yield { kind: "tool", id: `read-${index}`, name: "task_read", input: {} };
        return;
      }
      yield { kind: "delta", text: "W1 response" };
    }
  });
  const scope = runtime.createToolScope({ ...owner, sessionId: "session:one" });
  const other = runtime.createToolScope({ ...owner, sessionId: "session:two" });
  const event = { principalId: owner.principalId, principalTrust: owner.principalTrust, channelId: "fixture.channel" };
  try {
    const mine = runtime.backgroundJobs.start(scope, { name: jobName, async run() { return { exitCode: 0 }; } });
    const theirs = runtime.backgroundJobs.start(other, { name: "other scope notice", async run() { return { exitCode: 0 }; } });
    await expect.poll(() => runtime.backgroundJobs.list(scope)[0]?.status).toBe("completed");
    await expect.poll(() => runtime.backgroundJobs.list(other)[0]?.status).toBe("completed");
    expect((await runtime.ingest({ ...event, sessionId: scope.sessionId, text: "First", nowMs: 10 })).cycles).toHaveLength(0);
    expect((await runtime.ingest({ ...event, sessionId: other.sessionId, text: "Other message", nowMs: 20 })).cycles).toHaveLength(0);
    await runtime.advanceTime(150);
    expect(requests).toHaveLength(2);
    expect(requests[0]?.messages).toContainEqual({ role: "developer_frame", content: fragment });
    expect(requests[0]?.messages).toContainEqual({ role: "untrusted_observation", content: `Background job ${mine.jobId} completed` });
    expect(JSON.stringify(requests[0]?.messages)).not.toContain(theirs.jobId);
    expect(JSON.stringify(requests[1]?.messages)).not.toContain("First");
    for (const request of requests) expect(request.tools.map(tool => tool.name)).toEqual(["task_read"]);
    expect(requests[0]?.messages.filter(message => message.role === "system_invariant")).toHaveLength(1);
    await runtime.ingest({ ...event, sessionId: scope.sessionId, text: "Continue", nowMs: 160 });
    await runtime.advanceTime(290);
    expect(requests[2]?.messages).toContainEqual({ role: "user", content: "First" });
    expect(JSON.stringify(requests[2]?.messages)).not.toContain(mine.jobId);
    await runtime.ingest({ ...event, sessionId: scope.sessionId, text: "Check repeated reads", nowMs: 300 });
    const [guarded] = await runtime.advanceTime(420);
    expect(guarded?.action.rounds[0]?.receipts.at(-1)?.result).toMatchObject({
      status: "failed", error: expect.stringContaining("EXECUTION_GUARD_BLOCKED")
    });
  } finally {
    runtime.stop();
    await host.dispose();
  }
});

it("uses W2 task-owned jobs and context while enforcing its latched taint per model step", async () => {
  const executions: { scope: AgentToolScope; name: string }[] = [];
  let observedNotice = false;
  const host = createHost((scope, name) => { executions.push({ scope, name }); });
  const runtime = createUniversalAgent({ host, contextRole, toolRoutingMode: "dual_speed_w1_w2" });
  const scope = runtime.createToolScope({ ...owner, sessionId: "task:one" });
  try {
    runtime.startAsyncGoalTask({
      taskId: "one", goal: "Run approved task", sourceEventId: "evt_task", capabilityRisk: "high_side_effect_privileged"
    });
    runtime.approveAsyncGoalTask("one");
    const result = await runtime.executeAsyncGoalTask({
      taskId: "one", scope, inputs: [{ role: "user", content: "Execute the approved task" }],
      highRiskOwnerApproved: true,
      async *model(request) {
        observedNotice ||= request.messages.some(message => message.role === "untrusted_observation" &&
          typeof message.content === "string" && message.content.startsWith("Background job"));
        const names = request.tools.map(tool => tool.name);
        expect(request.messages).toContainEqual({ role: "developer_frame", content: fragment });
        if (request.step === 0) {
          expect(names).toContain("task_write");
          yield { kind: "tool", id: "create-job", name: "task_write", input: {} };
          return;
        }
        if (request.step === 1) {
          await expect.poll(() => runtime.backgroundJobs.list(scope)[0]?.status).toBe("completed");
          yield { kind: "tool", id: "read-source", name: "task_read", input: {} };
          return;
        }
        expect(names).not.toContain("task_write");
        const allMessages = JSON.stringify(request.messages);
        expect(allMessages).toContain("external");
        yield { kind: "delta", text: "Task settled" };
      }
    });
    expect(result.report.stopReason).toBe("finished");
    expect(observedNotice).toBe(true);
    expect(result.task.taint_level).toBe("untrusted_external");
    expect(executions).toEqual([{ scope, name: "write" }, { scope, name: "read" }]);
  } finally {
    runtime.stop();
    await host.dispose();
  }
});
