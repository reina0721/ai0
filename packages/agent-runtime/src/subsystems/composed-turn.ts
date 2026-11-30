import { computeToolInputDigest, resolveTurnActiveTaint, type AgentBindings, type AgentOptions } from "@kernelbrand/agent-core";
import { TaintLevelSchema, type TaintLevel } from "@kernelbrand/protocol";
import type { AdmittedAgentObservation } from "./composed-agent.js";

export const DEFAULT_SESSION_ID = "session:default";

export interface ManagedTurnContext {
  observation: AdmittedAgentObservation;
  sessionId: string;
  exposedMemoryIds: Set<string>;
  getActiveTaint: () => TaintLevel;
  selection?: Pick<AgentOptions, "adapter" | "model"> & Pick<AgentBindings, "modelPackageId" | "allowsTool">;
}

/** The observed and resumed turn paths use the same context and taint lifecycle. */
export async function withManagedAgentTurn<T>(
  options: {
    context: Omit<ManagedTurnContext, "getActiveTaint">;
    runInContext(context: ManagedTurnContext, work: () => Promise<T>): Promise<T>;
    buildBindings(onTaintUpdate: (taint: TaintLevel) => void): AgentBindings;
    verifyGoal?: AgentOptions["verifyGoal"];
  },
  run: (
    bindings: AgentBindings,
    verifyGoal: NonNullable<AgentOptions["verifyGoal"]>
  ) => Promise<T>
): Promise<T> {
  let activeTaint = options.context.observation.taintLevel;
  const updateTaint = (taint: TaintLevel) => {
    if (TaintLevelSchema.options.indexOf(taint) > TaintLevelSchema.options.indexOf(activeTaint)) activeTaint = taint;
  };
  const bindings = options.buildBindings(updateTaint);
  const context: ManagedTurnContext = { ...options.context, getActiveTaint: () => activeTaint };
  return options.runInContext(context, () => run(bindings, async (rounds, signal) => {
      updateTaint(resolveTurnActiveTaint(bindings, rounds));
      if (options.verifyGoal) return options.verifyGoal(rounds, signal);
      const outcomes = new Map<string, boolean>();
      for (const {call, result} of rounds.flatMap(round => round.receipts)) {
        if (result.status !== "failed" && result.operationSucceeded !== undefined) {
          outcomes.set(call.name + ":" + computeToolInputDigest(call.input), result.operationSucceeded);
        }
      }
      return [...outcomes.values()].every(succeeded => succeeded);
  }));
}
