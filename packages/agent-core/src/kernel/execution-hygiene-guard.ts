import type { AgentExecutionGuard, AgentExecutionGuardDecision, AgentRound, AgentToolCall } from "@kernelbrand/protocol";
import { computeToolInputDigest } from "./idempotency-ledger.js";

const DEFAULT_EXCLUSIONS = [
  "workspace.terminal_read", "agent.check_subagents", "agent.read_tool_result", "agent.list_jobs", "agent.read_job", "agent.wait_job"
];

export interface LoopHygieneGuardConfig {
  readonly thresholds?: readonly [remind: number, warn: number, block: number];
  readonly exclude?: readonly string[];
  readonly argumentsPreviewChars?: number;
}

type HygieneDecision = Extract<AgentExecutionGuardDecision, { action: "allow" | "block" }>;
type HygieneInput = Pick<Parameters<NonNullable<AgentExecutionGuard["beforeToolCall"]>>[0], "runId" | "step" | "call">;

export function createLoopHygieneGuard(config: LoopHygieneGuardConfig = {}, rounds: readonly AgentRound[] = [], initialRunId?: string) {
  const [remind, warn, block] = config.thresholds ?? [3, 5, 8];
  if (![remind, warn, block].every(Number.isSafeInteger) || remind < 2 || warn <= remind || block <= warn) {
    throw new RangeError("Invalid loop hygiene thresholds");
  }
  const previewChars = config.argumentsPreviewChars ?? 500;
  if (!Number.isSafeInteger(previewChars) || previewChars < 1) throw new RangeError("Invalid loop hygiene argument preview size");
  const excluded = (config.exclude ?? DEFAULT_EXCLUSIONS).map(pattern => new RegExp(
    `^${pattern.split("*").map(part => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, "u"
  ));
  const states = new Map<string, { lastKey?: string; count: number; decisions: Map<string, HygieneDecision> }>();
  const decide = (call: AgentToolCall, count: number): HygieneDecision => {
    if (count >= block) return { action: "block", reason: `Repeated ${call.name} with the same arguments ${count} times. Change approach before trying again.` };
    if (count === warn) {
      const parameters = Array.from(JSON.stringify(call.input ?? null));
      const preview = parameters.slice(0, previewChars).join("") + (parameters.length > previewChars ? "…" : "");
      return { action: "allow", notice: `${call.name} has received the same arguments ${count} times. Review the previous results and use a different approach. Arguments: ${preview}` };
    }
    if (count === remind) return { action: "allow", notice: `This is identical to the preceding ${count - 1} calls to ${call.name}. Check whether an earlier result already answers the question.` };
    return { action: "allow" };
  };
  const beforeToolCall = ({ runId, step, call }: HygieneInput): HygieneDecision => {
    if (excluded.some(pattern => pattern.test(call.name))) return { action: "allow" };
    const state = states.get(runId) ?? { lastKey: undefined, count: 0, decisions: new Map<string, HygieneDecision>() };
    states.set(runId, state);
    const coordinate = JSON.stringify([step, call.id]);
    const previous = state.decisions.get(coordinate);
    if (previous) return previous;
    const key = `${call.name}:${computeToolInputDigest(call.input)}`;
    state.count = state.lastKey === key ? state.count + 1 : 1;
    state.lastKey = key;
    const decision = decide(call, state.count);
    state.decisions.set(coordinate, decision);
    return decision;
  };
  if (initialRunId) for (const [step, round] of rounds.entries()) {
    for (const { call } of round.receipts) beforeToolCall({ runId: initialRunId, step, call });
  }
  return { beforeToolCall, reset(runId: string) {
    const state = states.get(runId);
    if (state) { state.lastKey = undefined; state.count = 0; }
  } } satisfies AgentExecutionGuard & { reset(runId: string): void };
}
