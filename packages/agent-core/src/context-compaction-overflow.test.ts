import { ExtensionCoreHost } from "@kernelbrand/extension-core";
import type { AgentRound, AgentToolDefinition } from "@kernelbrand/protocol";
import { describe, expect, it } from "vitest";
import { AgentCore } from "./index.js";
import { pruneToolResults } from "./subsystems/context-compactor.js";

const valueSchema = { jsonSchema: {}, parse: (value: unknown) => value };

describe("context window processing", () => {
  it("prunes complete code points without altering the receipt pairing", () => {
    const call = { kind: "tool" as const, id: "log", name: "read_log", input: {} };
    const original = "😀".repeat(260);
    const rounds: AgentRound[] = [{ text: "", receipts: [{ call, result: { status: "verified", value: original } }] }];
    const result = pruneToolResults(rounds, 51);
    expect(result).toMatchObject({ count: 1, removedCodePoints: 209 });
    const receipt = result.rounds[0]?.receipts[0];
    expect(receipt?.call).toEqual(call);
    expect(receipt?.result).toEqual({
      status: "verified", value: "😀".repeat(25) + "\n[... 209 code points pruned ...]\n" + "😀".repeat(26)
    });
    expect(rounds[0]?.receipts[0]?.result).toEqual({ status: "verified", value: original });
  });

  it("repairs one model request after earlier tool settlement and consumes buffered inputs once", async () => {
    const host = new ExtensionCoreHost();
    const core = new AgentCore({ host });
    let reads = 0;
    let attempts = 0;
    let snapshots = 0;
    const included: string[][] = [];
    const events: string[] = [];
    const read: AgentToolDefinition = {
      name: "read_log",
      description: "Returns a long diagnostic result",
      inputSchema: valueSchema,
      resultSchema: valueSchema,
      capabilityRisk: "read_only_safe",
      resultTaint: "untrusted_external",
      execute() {
        reads++;
        return { status: "verified", value: { visible: "😀".repeat(1800), internal: "private-status" } };
      },
      project: value => (value as { visible: string }).visible
    };
    const privileged: AgentToolDefinition = {
      ...read, name: "privileged", capabilityRisk: "high_side_effect_privileged"
    };
    try {
      const result = await core.runTurn({
        inputs: [{ role: "user", content: "Analyze the report" }],
        bindings: {
          host,
          hostTools: [{ definition: read }, { definition: privileged }],
          artifactOffloadOptions: { maxInlineChars: 100_000 },
          allowsTool: (_id, name, meta) => name === read.name || meta.activeTurnTaint === "trusted_owner"
        },
        signal: new AbortController().signal,
        takeStepInputs() {
          snapshots++;
          return snapshots === 2 ? {
            inputs: [{ id: "steer-1", role: "user", content: "Only report diagnostics" }],
            onIncluded: ids => { included.push([...ids]); }
          } : { inputs: [], onIncluded: () => undefined };
        },
        onLifecycleEvent: event => events.push(event.kind),
        async *model(request) {
          if (request.step === 0) {
            yield { kind: "tool", id: "log-call", name: "read_log", input: {} };
            return;
          }
          attempts++;
          expect(request.tools.map(tool => tool.name)).toEqual(["read_log"]);
          expect(request.messages).toContainEqual({ role: "user", content: "Only report diagnostics" });
          if (attempts === 1) throw Object.assign(new Error("Context length exceeded"), { code: "MODEL_CONTEXT_LIMIT" });
          expect(request.messages).toContainEqual(expect.objectContaining({ role: "tool", callId: "log-call" }));
          expect(JSON.stringify(request.messages)).toContain("code points pruned");
          expect(JSON.stringify(request.messages)).not.toContain("private-status");
          yield { kind: "delta", text: "Diagnostics ready." };
        }
      });
      expect({ reads, attempts, snapshots }).toEqual({ reads: 1, attempts: 2, snapshots: 2 });
      expect(included).toEqual([["steer-1"]]);
      expect(events).toContain("tool_results_pruned");
      expect(events).toContain("model_request_recompiled");
      const recovery = result.steps.find(step => step.requestRecovery)?.requestRecovery;
      expect(recovery?.reason).toBe("context_overflow");
      expect(recovery!.before.size).toBeGreaterThan(recovery!.after.size);
      expect(result.replayRounds?.[0]?.receipts[0]?.result).toMatchObject({ value: "😀".repeat(1800) });
    } finally {
      core.dispose();
      await host.dispose();
    }
  });

  it("inherits taint only from history or summaries present in the transmitted request", async () => {
    const host = new ExtensionCoreHost();
    const core = new AgentCore({host});
    try {
      const result = await core.runTurn({
        signal: new AbortController().signal,
        inputs: [{role:"user",content:"New request"}],
        history: [{sourceEventId:"older",user:"Archived untrusted material",taint:"untrusted_external",rounds:[]}],
        adapter: {
          capabilities: {tools:false,structuredOutput:false},
          measureInput: ({messages}) => ({tokens:JSON.stringify(messages).includes("Archived untrusted") ? 512 : 24,maxInputTokens:128}),
          async *model({messages,manifest}) {
            expect(JSON.stringify(messages)).not.toContain("Archived untrusted");
            expect(manifest.contextProvenance?.eventIds).not.toContain("older");
            yield {kind:"finish"};
          }
        }
      });
      expect(result.replayTaint).toBe("trusted_owner");
      expect(result.historyCompaction).toBeUndefined();
    } finally { core.dispose(); await host.dispose(); }
  });

  it("preserves an overflow error after emitting reasoning", async () => {
    const host = new ExtensionCoreHost();
    const core = new AgentCore({ host });
    const visible: string[] = [];
    let requests = 0;
    try {
      await expect(core.runTurn({
        inputs: [{ role: "user", content: "Continue" }],
        history: [{ user: "Previous turn ".repeat(200), rounds: [] }],
        signal: new AbortController().signal,
        onReasoningDelta: text => { visible.push(text); },
        async *model() {
          requests++;
          yield { kind: "reasoning_delta", text: "Already delivered" };
          yield { kind: "error", code: "MODEL_CONTEXT_LIMIT", message: "Too large" };
        }
      })).rejects.toMatchObject({ code: "MODEL_CONTEXT_LIMIT" });
      expect(requests).toBe(1);
      expect(visible).toEqual(["Already delivered"]);
    } finally {
      core.dispose();
      await host.dispose();
    }
  });

  it("makes one smaller retry when the provider continues returning context overflow", async () => {
    const host = new ExtensionCoreHost();
    const core = new AgentCore({ host });
    const sizes: number[] = [];
    try {
      await expect(core.runTurn({
        inputs: [{ role: "user", content: "Continue" }],
        history: [{ user: "Previous turn ".repeat(200), rounds: [] }],
        signal: new AbortController().signal,
        async *model({ messages }) {
          sizes.push(JSON.stringify(messages).length);
          yield { kind: "error", code: "MODEL_CONTEXT_LIMIT", message: "Too large" };
        }
      })).rejects.toMatchObject({ code: "MODEL_CONTEXT_LIMIT" });
      expect(sizes).toHaveLength(2);
      expect(sizes[1]).toBeLessThan(sizes[0]!);
    } finally {
      core.dispose();
      await host.dispose();
    }
  });
});
