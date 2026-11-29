import { resolveTurnActiveTaint, type AgentBindings, type StepJournalPort } from "@ai0/agent-core";
import {
  SuspendedTurnRecoveryContextSchema,
  type AgentModelAdapter,
  type AgentOutputProfile,
  type SuspendedTurnCheckpoint,
  type SuspendedTurnRecoveryContext
} from "@ai0/protocol";
import type { AdmittedAgentObservation } from "./composed-agent.js";

export class SuspendedTurnCheckpointFormatError extends TypeError {
  readonly code = "INVALID_SUSPENDED_TURN_CHECKPOINT";

  constructor(checkpointId: string) {
    super(`Invalid suspended turn checkpoint format: ${checkpointId}`);
    this.name = "SuspendedTurnCheckpointFormatError";
  }
}

export class SuspendedTurnDependencyError extends Error {
  readonly code = "SUSPENDED_TURN_DEPENDENCY_UNAVAILABLE";
}

export interface SuspendedTurnDependencies {
  readonly adapter?: AgentModelAdapter;
  readonly model?: AgentModelAdapter["model"];
  readonly profile?: AgentOutputProfile;
}

export class ComposedCheckpoints {
  private readonly pending = new Map<string, { checkpoint: SuspendedTurnCheckpoint; dependencies?: SuspendedTurnDependencies }>();

  constructor(private readonly backing?: StepJournalPort) {}

  list(): readonly SuspendedTurnCheckpoint[] {
    return [...this.pending.values()].map(({ checkpoint }) => structuredClone(checkpoint));
  }

  clearCache(): void {
    this.pending.clear();
  }

  load(id: string) {
    const inMemory = this.pending.get(id);
    let checkpoint: SuspendedTurnCheckpoint | undefined;
    try {
      checkpoint = this.backing?.saveSuspendedCheckpoint && this.backing.loadSuspendedCheckpoint
        ? this.backing.loadSuspendedCheckpoint(id)
        : inMemory?.checkpoint ?? this.backing?.loadSuspendedCheckpoint?.(id);
    } catch (error) {
      if (error instanceof SyntaxError) throw new SuspendedTurnCheckpointFormatError(id);
      throw error;
    }
    if (!checkpoint) throw new Error(`Unknown suspended turn checkpoint: ${id}`);
    const context = SuspendedTurnRecoveryContextSchema.safeParse(checkpoint.recoveryContext);
    if (checkpoint.checkpointId !== id || !context.success) {
      throw new SuspendedTurnCheckpointFormatError(id);
    }
    return { checkpoint, context: context.data, dependencies: inMemory?.dependencies };
  }

  journal(
    observation: AdmittedAgentObservation,
    sessionId: string,
    exposedMemoryIds: ReadonlySet<string>,
    bindings: AgentBindings,
    getScopedRecovery?: () => SuspendedTurnRecoveryContext["scoped"],
    dependencies?: SuspendedTurnDependencies
  ): StepJournalPort {
    return {
      appendStep: entry => this.backing?.appendStep(entry),
      loadSteps: runId => this.backing?.loadSteps(runId) ?? [],
      saveSuspendedCheckpoint: checkpoint => {
        const activeTaint = resolveTurnActiveTaint(bindings, [
          ...checkpoint.rounds,
          {
            text: checkpoint.partialStepText,
            receipts: checkpoint.completedReceiptsInStep.map(({ call, canonical }) => ({ call, result: canonical }))
          }
        ]);
        const recoveryContext = SuspendedTurnRecoveryContextSchema.parse({
          version: 1,
          sessionId,
          observation,
          activeTaint,
          exposedMemoryIds: [...exposedMemoryIds],
          toolScope: bindings.toolScope,
          scoped: getScopedRecovery?.()
        });
        const saved = structuredClone({ ...checkpoint, recoveryContext });
        this.backing?.saveSuspendedCheckpoint?.(saved);
        this.pending.set(saved.checkpointId, { checkpoint: saved, dependencies });
      },
      loadSuspendedCheckpoint: id => this.pending.get(id)?.checkpoint ?? this.backing?.loadSuspendedCheckpoint?.(id),
      deleteSuspendedCheckpoint: id => {
        this.backing?.deleteSuspendedCheckpoint?.(id);
        this.pending.delete(id);
      }
    };
  }
}
