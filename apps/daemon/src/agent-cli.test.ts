import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryCognitiveMemoryProvider } from "@ai0/cognition-core";
import type { AgentModelAdapter, CognitionMemoryRecord, CognitionMemoryRevisionOutcome } from "@ai0/protocol";
import { cognitionMemoryProviderFacet } from "@ai0/sdk";
import { describe, expect, it, vi } from "vitest";
import { createStandaloneCliAgent, parseAgentCliArgs, runAgentCli } from "./agent-cli.js";

describe("standalone pnpm agent CLI (apps/daemon/src/agent-cli.ts)", () => {
  it("cancels an in-flight local model request and removes its SIGINT handler", async () => {
    const directory = mkdtempSync(join(tmpdir(), "ai0-agent-cli-interrupt-"));
    const originalListeners = process.listenerCount("SIGINT");
    let requests = 0;
    const server = createServer(() => {
      requests++;
      process.emit("SIGINT", "SIGINT");
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const errors: string[] = [];
    const output: string[] = [];
    for (const key of ["AI0_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"]) vi.stubEnv(key, "");
    try {
      const status = await runAgentCli(["--workspace", directory, "--provider", "ollama", "--model", "fixture", "--base-url", baseUrl,
        "--prompt", "Wait for the local fixture."], { writeOut: text => output.push(text), writeErr: text => errors.push(text) });
      expect(requests).toBe(1);
      expect(status).toBe(130);
      expect(output).toEqual([]);
      expect(errors.join("")).toContain("Cancelled active turn");
      expect(process.listenerCount("SIGINT")).toBe(originalListeners);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      vi.unstubAllEnvs();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("passes local Docker options to the workspace tool provider", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ai0-agent-cli-workspace-"));
    const args = parseAgentCliArgs([
      "--workspace", dir, "--allow-command", "--docker-image=fixture:dev", "--docker-wsl-distribution", "Ubuntu-24.04", "--sandbox"
    ]);
    const { runtime, host } = await createStandaloneCliAgent(args);
    try {
      expect(host.getPackage("builtin.workspace-tools")?.config).toMatchObject({
        enable_command_execution: true,
        docker_image: "fixture:dev",
        docker_wsl_distribution: "Ubuntu-24.04"
      });
    } finally {
      runtime.stop();
      host.unmountPackage("builtin.workspace-tools");
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("auto-discovers builtin toolpacks & SKILL.md manuals headlessly and binds --skill into developer_frame", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ai0-agent-cli-"));
    try {
      writeFileSync(join(dir, "README.md"), "# Sample Workspace\n", "utf8");
      const outChunks: string[] = [];
      const errChunks: string[] = [];

      const exitCode = await runAgentCli(
        [
          "--workspace",
          dir,
          "--sandbox",
          "--skill",
          "builtin.skill.systematic-code-engineering",
          "--prompt",
          "List files and summarize"
        ],
        {
          writeOut: (t) => outChunks.push(t),
          writeErr: (t) => errChunks.push(t)
        }
      );

      expect(exitCode).toBe(0);
      expect(errChunks).toEqual([]);
      const output = outChunks.join("");
      expect(output).toContain("README.md");
      expect(output).toContain("SkillManualBound=true");
      expect(output).toContain("List files and summarize");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    { memorySource: "default", error: undefined },
    { memorySource: "extension", error: undefined },
    { memorySource: "missing", error: "MEMORY_REVISION_TARGET_NOT_FOUND" },
    { memorySource: "read-only extension", error: "MEMORY_REVISION_TARGET_UNCONFIRMED" },
    { memorySource: "unauthorized extension", error: "MEMORY_REVISION_TARGET_UNCONFIRMED" },
    { memorySource: "failing extension", error: "MEMORY_REVISION_TARGET_UNCONFIRMED" },
    { memorySource: "hanging extension", error: "MEMORY_REVISION_TARGET_UNCONFIRMED" }
  ])("reports the actual memory revision result for $memorySource", async ({ memorySource, error }) => {
    const dir = mkdtempSync(join(tmpdir(), "ai0-agent-cli-memory-"));
    const targetMemoryId = "mem_target";
    const dependentMemoryId = "mem_dependent";
    const unrelatedMemoryId = "mem_unrelated";
    const records: CognitionMemoryRecord[] = [
      {
        memoryId: targetMemoryId,
        content: "The building closes on Monday.",
        memoryTier: "semantic_fact",
        audienceScope: "only_owner",
        createdAtMs: 1
      },
      {
        memoryId: dependentMemoryId,
        content: "Plan to visit before Monday.",
        memoryTier: "semantic_fact",
        audienceScope: "only_owner",
        createdAtMs: 1,
        basedOnMemoryIds: [targetMemoryId]
      },
      {
        memoryId: unrelatedMemoryId,
        content: "The elevator is available.",
        memoryTier: "semantic_fact",
        audienceScope: "only_owner",
        createdAtMs: 1
      }
    ];
    let toolCall: { id: string; name: string; input: object } | undefined;
    let projectedResult: unknown;
    const adapter: AgentModelAdapter = {
      capabilities: { tools: true, structuredOutput: false },
      async *model(request) {
        if (toolCall && request.rounds.length === 0) {
          expect(request.tools.map((tool) => tool.name)).toContain(toolCall.name);
          yield { kind: "tool", ...toolCall };
        } else {
          const receipt = request.messages.find((message) => message.role === "tool" && message.callId === toolCall?.id);
          if (receipt?.role === "tool") projectedResult = receipt.result;
          yield { kind: "delta", text: "Checked." };
        }
        yield { kind: "finish" };
      }
    };
    const { runtime, host } = await createStandaloneCliAgent(parseAgentCliArgs(["--workspace", dir]), {
      adapter,
      agentToolsDir: dir,
      builtinSkillsDir: dir
    });
    const provider = new InMemoryCognitiveMemoryProvider({ initialRecords: records });
    let providerCalls = 0;
    let providerSignal: AbortSignal | undefined;
    let resolveLateRevision: ((outcome: CognitionMemoryRevisionOutcome) => void) | undefined;

    try {
      if (memorySource === "default") {
        for (const record of records) runtime.defaultMemory.store(record);
      } else if (memorySource !== "missing") {
        host.mountPackage({
          manifest: {
            manifest_version: "2.0.0",
            extension_id: "example.revision_fixture",
            display_name: "Revision fixture",
            author: "test",
            version: "1",
            carrier_kind: "native_code_plugin",
            facets: [cognitionMemoryProviderFacet.id],
            permissions: {
              read_blackboard_domains: ["D3_MEMORY_PROJECTION"],
              propose_mutation_domains: memorySource === "unauthorized extension" ? [] : ["D3_MEMORY_PROJECTION"],
              max_audience_scope: "only_owner",
              network_access: false
            }
          },
          activate(scope) {
            scope.contributeFacet(cognitionMemoryProviderFacet, {
              retrieve: provider.retrieve.bind(provider),
              ...(memorySource !== "read-only extension"
                ? { revise: async (...args) => {
                    providerCalls++;
                    if (memorySource === "failing extension") throw new Error("provider unavailable");
                    if (memorySource === "hanging extension") {
                      providerSignal = args[1];
                      return new Promise<CognitionMemoryRevisionOutcome>((resolve) => { resolveLateRevision = resolve; });
                    }
                    const outcome = provider.revise(...args);
                    return {
                      ...outcome,
                      invalidatedMemoryIds: outcome.invalidatedMemoryIds.filter((id) => id !== args[0].targetMemoryId)
                    };
                  } }
                : {})
            });
          }
        });
        expect(runtime.defaultMemory.getById(targetMemoryId)).toBeUndefined();
      }

      const sourceEventId = "evt_task_fixture";
      await runtime.ingest({ eventId: sourceEventId, text: "Plan two independent building arrangements." });
      for (const [taskId, memoryId] of [["task_dependent", dependentMemoryId], ["task_unrelated", unrelatedMemoryId]] as const) {
        runtime.taskWorker.startTask({
          task_id: taskId,
          goal: `Follow ${memoryId}`,
          source_event_id: sourceEventId,
          principal: "owner_verified",
          audience_scope: "only_owner",
          capability_risk: "low_read_and_scoped_write",
          based_on_memory_ids: [memoryId],
          steps: [{ step_title: "Confirm the arrangement." }]
        });
      }

      const before = runtime.coordinator.getSnapshot().domain_revs.D3_MEMORY_PROJECTION;
      toolCall = { id: "revision", name: "agent.revise_memory", input: { targetMemoryId, relation: "contradicts" } };
      if (memorySource === "hanging extension") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const pendingReport = runtime.ingest({ text: "Check the building's closing day." });
      if (memorySource === "hanging extension") {
        const settled = vi.fn();
        void pendingReport.then(settled, settled);
        await vi.advanceTimersByTimeAsync(0);
        expect(providerCalls).toBe(1);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(settled).toHaveBeenCalledTimes(1);
        expect(providerSignal?.aborted).toBe(true);
      }
      const report = await pendingReport;
      const result = report.cycles.at(-1)?.action.rounds[0]?.receipts[0]?.result;
      expect(projectedResult).toEqual(result);
      const snapshot = runtime.coordinator.getSnapshot();
      const afterward = snapshot.domain_revs.D3_MEMORY_PROJECTION;
      expect(snapshot.D4_COMMITMENTS_TASKS.active_tasks.task_unrelated?.status).toBe("running");
      expect(providerCalls).toBe(["extension", "failing extension", "hanging extension"].includes(memorySource) ? 1 : 0);

      if (error) {
        expect(result).toEqual({ status: "failed", error });
        expect(afterward).toBe(before);
        expect(snapshot.D4_COMMITMENTS_TASKS.active_tasks.task_dependent?.status).toBe("running");
        expect(runtime.defaultMemory.listAll()).toEqual([]);
        if (memorySource !== "missing") {
          expect(provider.getById(targetMemoryId)?.validityStatus).toBe("active");
          expect(provider.getById(dependentMemoryId)?.validityStatus).toBe("active");
        }
      } else {
        expect(result).toMatchObject({
          status: "verified",
          value: { accepted: true, invalidatedMemoryIds: [targetMemoryId, dependentMemoryId] }
        });
        expect(afterward).toBe(before + 1);
        expect(snapshot.D4_COMMITMENTS_TASKS.active_tasks.task_dependent?.status).toBe("premise_invalidated_needs_review");
        const store = memorySource === "default" ? runtime.defaultMemory : provider;
        expect(store.getById(targetMemoryId)).toMatchObject({
          content: records[0]?.content,
          validityStatus: "refuted_invalidated"
        });
        expect(store.getById(dependentMemoryId)?.validityStatus).toBe("stale_premise_invalidated");
      }

      if (memorySource === "hanging extension") {
        resolveLateRevision?.({ updatedTarget: true, invalidatedMemoryIds: [targetMemoryId, dependentMemoryId] });
        await vi.advanceTimersByTimeAsync(0);
        expect(runtime.coordinator.getSnapshot()).toEqual(snapshot);
      }

      if (!error || memorySource === "missing") {
        toolCall = { id: "recall", name: "agent.recall_memory", input: { query: "" } };
        projectedResult = undefined;
        const recallReport = await runtime.ingest({ text: "Recall current building arrangements." });
        expect(projectedResult).toEqual(recallReport.cycles.at(-1)?.action.rounds[0]?.receipts[0]?.result);
        expect(projectedResult).toMatchObject({
          status: "verified",
          value: { memories: error ? [] : [{ memoryId: unrelatedMemoryId }] }
        });
      }
    } finally {
      resolveLateRevision?.({ updatedTarget: false, invalidatedMemoryIds: [] });
      if (memorySource === "hanging extension") vi.useRealTimers();
      runtime.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
