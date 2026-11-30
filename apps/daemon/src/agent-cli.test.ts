import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryCognitiveMemoryProvider } from "@kernelbrand/cognition-core";
import type { AgentModelAdapter, CognitionMemoryRecord, CognitionMemoryRevisionOutcome } from "@kernelbrand/protocol";
import { cognitionMemoryProviderFacet } from "@kernelbrand/sdk";
import { describe, expect, it, vi } from "vitest";
import { createStandaloneCliAgent, parseAgentCliArgs, runAgentCli } from "./agent-cli.js";

describe("standalone pnpm agent CLI (apps/daemon/src/agent-cli.ts)", () => {
  it("persists native history and searches it from another CLI session only when an external database is supplied", async () => {
    const directory = mkdtempSync(join(tmpdir(), "kernelbrand-cli-history-"));
    const workspace = join(directory, "workspace");
    const otherWorkspace = join(directory, "other-workspace");
    const db = join(directory, "private", "history.sqlite");
    mkdirSync(workspace);
    mkdirSync(otherWorkspace);
    const needle = "aquamarine build primer";
    const previous: unknown[] = [];
    const results: unknown[] = [];
    const adapter: AgentModelAdapter = {
      capabilities: { tools: true, structuredOutput: false },
      async *model({ messages, rounds, tools, prompt }) {
        const latest = prompt.users.at(-1);
        if (latest === needle) expect(messages.map(message => message.role)).toEqual(["system_invariant", "user"]);
        if (latest === "Find the earlier memo" && !rounds.length) {
          expect(tools.map(tool => tool.name)).toContain("agent.search_sessions");
          yield { kind: "tool", id: "search", name: "agent.search_sessions", input: { query: needle } };
        } else {
          if (latest === "Find the earlier memo") results.push(rounds.at(-1)?.receipts[0]?.result);
          else if (latest === "Continue this earlier session") previous.push(...messages);
          yield { kind: "delta", text: latest === needle ? "Recorded the project memo." : "Checked." };
        }
        yield { kind: "finish" };
      }
    };
    const open = (name: string, root: string, history?: string) => createStandaloneCliAgent(parseAgentCliArgs([
      "--workspace", root, "--session", name, ...(history ? ["--history-db", history] : [])
    ]), { adapter });
    const send = async (name: string, root: string, text: string, history?: string) => {
      const cli = await open(name, root, history);
      try { return await cli.submit(text); } finally { await cli.close(); }
    };
    try {
      await send("ephemeral", workspace, "No disk write");
      expect(readdirSync(workspace)).toEqual([]);
      const forbidden = join(workspace, "assistant.sqlite");
      await expect(open("deny", workspace, forbidden)).rejects.toThrow("outside the workspace");
      expect(existsSync(forbidden)).toBe(false);
      const alias = join(directory, "workspace-link");
      symlinkSync(workspace, alias, process.platform === "win32" ? "junction" : "dir");
      await expect(open("deny", workspace, join(alias, "assistant.sqlite"))).rejects.toThrow("outside the workspace");
      await send("notes", workspace, needle, db);
      await send("notes", workspace, "Continue this earlier session", db);
      expect(previous).toEqual(expect.arrayContaining([
        expect.objectContaining({ role: "user", content: needle }),
        expect.objectContaining({ role: "assistant", content: "Recorded the project memo." })
      ]));
      await send("review", workspace, "Find the earlier memo", db);
      expect(results.at(-1)).toMatchObject({ status: "verified", value: { matches: [expect.objectContaining({ excerpt: expect.stringContaining(needle) })] } });
      await send("review", otherWorkspace, "Find the earlier memo", db);
      expect(results.at(-1)).toMatchObject({ status: "verified", value: { matches: [] } });
      const held = await open("notes", workspace, db);
      try {
        await expect(open("review", workspace, db)).rejects.toThrow("already in use");
      } finally {
        await held.close();
      }
      expect(readdirSync(workspace)).toEqual([]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("binds external LSP configuration and trusts a root instruction only at the Owner-pinned version", async () => {
    const directory = mkdtempSync(join(tmpdir(), "kernelbrand-cli-owner-config-"));
    const workspace = join(directory, "workspace");
    const config = join(directory, "lsp.json");
    mkdirSync(workspace);
    const instructions = "Follow the Owner's recorded workflow.";
    const path = join(workspace, "AGENTS.md");
    writeFileSync(path, instructions);
    writeFileSync(config, "[]");
    const hash = createHash("sha256").update(instructions).digest("hex");
    const messages: Array<Parameters<AgentModelAdapter["model"]>[0]["messages"]> = [];
    const cli = await createStandaloneCliAgent(parseAgentCliArgs([
      "--workspace", workspace, "--lsp-config", config, "--trust-root-instructions=AGENTS.md:" + hash
    ]), {
      adapter: { async *model(request) {
        messages.push(request.messages);
        yield { kind: "delta", text: "Received." };
        yield { kind: "finish" };
      } }
    });
    try {
      expect(cli.host.getPackage("builtin.workspace-tools")?.config).toMatchObject({ lsp_servers_json: "[]" });
      await cli.submit("Read the instructions");
      expect(messages.at(-1)).toContainEqual(expect.objectContaining({ role: "developer_frame", content: instructions }));
      writeFileSync(path, "Changed within the workspace.");
      await cli.submit("Check instruction version");
      expect(messages.at(-1)).toContainEqual(expect.objectContaining({ role: "untrusted_observation", content: "Changed within the workspace." }));
    } finally {
      await cli.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("cancels an in-flight local model request and removes its SIGINT handler", async () => {
    const directory = mkdtempSync(join(tmpdir(), "kernelbrand-agent-cli-interrupt-"));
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
    for (const key of ["KERNELBRAND_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"]) vi.stubEnv(key, "");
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
    const dir = mkdtempSync(join(tmpdir(), "kernelbrand-agent-cli-workspace-"));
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
    const dir = mkdtempSync(join(tmpdir(), "kernelbrand-agent-cli-"));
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
    const dir = mkdtempSync(join(tmpdir(), "kernelbrand-agent-cli-memory-"));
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
