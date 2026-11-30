import type { AgentPromptInput, AgentReplayTurn, AgentRound } from "@kernelbrand/protocol";
import { describe, expect, it } from "vitest";
import { assembleKernelStep } from "./kernel/authority-lanes.js";
import { assembleAgentStep } from "./subsystems/request-assembly.js";

function receipt(id: string): AgentRound["receipts"][number] {
  return {
    call: { kind: "tool", id, name: "fixture.read", input: {} },
    result: { status: "verified", value: "receipt " + id }
  };
}

const history: AgentReplayTurn[] = [{
  sourceEventId: "past-event",
  user: "previous question",
  userRole: "user",
  rounds: [
    { text: "", receipts: [receipt("past-read")] },
    { text: "previous answer", receipts: [] }
  ]
}];
const rounds: AgentRound[] = [{
  text: "reading",
  receipts: [receipt("read-one"), receipt("read-two")]
}];

const inputs: AgentPromptInput[] = [
  { role: "system_invariant", content: "host rules" },
  { role: "developer_frame", content: "identity", placement: { slot: "context_prefix" } },
  {
    id: "example-question", role: "untrusted_observation", content: "example question",
    placement: { slot: "before_history", trimGroup: "example-one", trimPriority: -1 }
  },
  {
    id: "example-answer", role: "untrusted_observation", content: "example answer",
    placement: { slot: "before_history", speaker: "assistant", trimGroup: "example-one", trimPriority: -1 }
  },
  { id: "mid-history", role: "untrusted_observation", content: "mid history", placement: { slot: "history_depth", depth: 2 } },
  { id: "after-user", role: "untrusted_observation", content: "after current question", placement: { slot: "history_depth", depth: 0 } },
  { role: "user", content: "current question" },
  { source: "runtime.owner_steer", role: "user", enteredModelStep: 1, content: "previous steer" },
  { source: "runtime.owner_steer", role: "user", enteredModelStep: 2, content: "latest steer" },
  { id: "guidance", role: "user", content: "character guidance", placement: { slot: "after_turn" } }
];

function assemble(parts: readonly AgentPromptInput[], maxInputTokens = 2_000, contextBudgetChars?: number) {
  return assembleAgentStep({
    stepId: "positioned-context", step: 2, signal: new AbortController().signal, inputs: parts, rounds, history, contextBudgetChars,
    model: {
      identity: { id: "position-fixture" }, live: () => true,
      adapter: {
        async *model() { yield { kind: "finish" }; },
        measureInput({ messages }) {
          return {
            maxInputTokens,
            tokens: messages.reduce((count, message) => count + (message.role === "tool"
              ? JSON.stringify(message.result).length : String(message.content).length), 0)
          };
        }
      }
    }
  });
}

describe("positioned context in a model step", () => {
  it("preserves tool batches, placing character guidance before the latest Owner steer", async () => {
    const { request } = await assemble(inputs);
    expect(request.messages.map(message => message.role === "tool" ? message.callId : message.content)).toEqual([
      "host rules", "identity", "example question", "example answer",
      "previous question", "", "past-read", "mid history", "previous answer",
      "current question", "after current question", "previous steer",
      "reading", "read-one", "read-two", "character guidance", "latest steer"
    ]);
    expect(request.messages[3]).toEqual({ role: "assistant", content: "example answer", calls: [], authoredReference: true });
    expect(request.messages[5]).toMatchObject({ role: "assistant", calls: [{ id: "past-read" }] });
    expect(request.messages[12]).toMatchObject({ role: "assistant", calls: [{ id: "read-one" }, { id: "read-two" }] });
    const guidance = request.manifest.fragments.find(part => part.id === "guidance");
    expect(guidance?.messageIndex).toBe(15);
  });

  it("evicts optional lore and a complete example before real history and restores the affected guidance", async () => {
    const parts = inputs.map(part => {
      if (part.id?.startsWith("example-")) return { ...part, content: String(part.content).repeat(12) };
      if (part.id === "guidance") return { ...part, placement: { ...part.placement!, omitWhenIncluded: ["evictable-lore"] } };
      return part;
    });
    parts.unshift({
      id: "optional-lore", role: "untrusted_observation", content: "evictable lore ".repeat(12),
      placement: { slot: "before_history", trimGroup: "evictable-lore", trimPriority: -2 },
      provenanceRefs: { eventIds: ["lore-event"] }
    });
    const before = (await assemble(parts)).request;
    expect(before.manifest.fragments.find(part => part.id === "guidance")).toMatchObject({ reason: "replaced" });
    const { request } = await assemble(parts, 390);
    const fragment = (id: string) => request.manifest.fragments.find(part => part.id === id);
    for (const id of ["optional-lore", "example-question", "example-answer"]) {
      expect(fragment(id)).toMatchObject({ reason: "budget", chars: 0 });
      expect(fragment(id)?.messageIndex).toBeUndefined();
    }
    expect(request.messages).toContainEqual({ role: "user", content: "previous question" });
    expect(request.messages).toContainEqual({ role: "user", content: "current question" });
    expect(request.messages.slice(-2)).toEqual([
      { role: "user", content: "character guidance" },
      { role: "user", content: "latest steer" }
    ]);
    expect(fragment("guidance")).toMatchObject({ reason: "included" });
    expect(request.manifest.contextProvenance?.eventIds).toEqual(["past-event"]);
  });

  it.each(["bound", "direct"] as const)("%s assembly applies an explicit char budget to complete optional groups", async mode => {
    const parts = inputs.map(part => part.id === "guidance"
      ? { ...part, placement: { ...part.placement!, omitWhenIncluded: ["disable-guidance"] } }
      : part);
    const lore = "disable guidance";
    parts.splice(1, 0, {
      id: "disable-guidance", role: "untrusted_observation", content: lore,
      placement: { slot: "before_history", trimGroup: "disable-guidance", trimPriority: 5 },
      provenanceRefs: { eventIds: ["lore-event"] }
    });
    const ordinaryChars = parts.filter(part => !part.placement?.trimGroup).reduce((sum, part) => sum + String(part.content).length, 0);
    const render = async (contextBudgetChars?: number) => mode === "bound"
      ? (await assemble(parts, 2_000, contextBudgetChars)).request
      : assembleKernelStep({
          stepId: "direct-positioned-context", step: 2, signal: new AbortController().signal,
          inputs: parts, rounds, history, contextBudgetChars
        });
    const full = await render();
    expect(full.messages).toContainEqual({ role: "assistant", content: "example answer", calls: [], authoredReference: true });
    expect(full.manifest.fragments.find(part => part.id === "guidance")).toMatchObject({ reason: "replaced", chars: 0 });
    expect(full.prompt.users).not.toContain("character guidance");

    const loreOnly = await render(ordinaryChars + lore.length);
    expect(loreOnly.messages).toContainEqual({ role: "untrusted_observation", content: lore });
    expect(loreOnly.prompt.users).not.toContain("character guidance");
    expect(loreOnly.manifest.contextProvenance?.eventIds).toContain("lore-event");

    const budgeted = await render(ordinaryChars + lore.length - 1);
    expect(budgeted.messages).toContainEqual({ role: "user", content: "previous question" });
    expect(budgeted.messages).toContainEqual({ role: "user", content: "current question" });
    expect(budgeted.messages.slice(-2)).toEqual([
      { role: "user", content: "character guidance" },
      { role: "user", content: "latest steer" }
    ]);
    expect(budgeted.manifest.contextProvenance?.eventIds).not.toContain("lore-event");
    for (const id of ["example-question", "example-answer"]) {
      for (const request of [loreOnly, budgeted]) {
        const fragment = request.manifest.fragments.find(part => part.id === id);
        expect(fragment).toMatchObject({ reason: "budget", chars: 0 });
        expect(fragment?.messageIndex).toBeUndefined();
      }
    }
  });
});
