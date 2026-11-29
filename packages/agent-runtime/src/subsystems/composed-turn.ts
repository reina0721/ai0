import { resolveTurnActiveTaint, type AgentBindings, type AgentOptions } from "@ai0/agent-core";
import type { TaintLevel } from "@ai0/protocol";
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
  const bindings = options.buildBindings((taint) => { activeTaint = taint; });
  const context: ManagedTurnContext = { ...options.context, getActiveTaint: () => activeTaint };
  return options.runInContext(context, () => run(bindings, async (rounds, signal) => {
      activeTaint = resolveTurnActiveTaint(bindings, rounds);
      return options.verifyGoal ? await options.verifyGoal(rounds, signal) : true;
  }));
}
