import { agentSkillManualFacet, resolveTurnActiveTaint, type AgentBindings, type StepJournalPort } from "@kernelbrand/agent-core";
import {
  AgentUserQuestionsSchema,
  SuspendedTurnRecoveryContextSchema,
  TaintLevelSchema,
  type AgentModelAdapter,
  type AgentOutputProfile,
  type SuspendedTurnCheckpoint,
  type SuspendedTurnRecoveryContext
} from "@kernelbrand/protocol";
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
  private readonly decisions = new Map<string, { json: string; running: boolean }>();

  constructor(private readonly backing?: StepJournalPort) {}

  list(): readonly SuspendedTurnCheckpoint[] {
    return [...this.pending.values()].map(({ checkpoint }) => structuredClone(checkpoint));
  }

  clearCache(): void {
    this.pending.clear();
    this.decisions.clear();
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
    if (checkpoint.checkpointId !== id || !context.success ||
      (checkpoint.suspensionKind !== undefined && checkpoint.suspensionKind !== "tool_approval" &&
        (checkpoint.suspensionKind !== "user_question" || !AgentUserQuestionsSchema.safeParse(checkpoint.questions).success))) {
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
        const watermark = checkpoint.activeTaint && TaintLevelSchema.options.indexOf(checkpoint.activeTaint) >
          TaintLevelSchema.options.indexOf(bindings.initialTaint ?? "trusted_owner") ? checkpoint.activeTaint : bindings.initialTaint;
        const activeTaint = resolveTurnActiveTaint({ ...bindings, initialTaint: watermark }, [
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
          skillPins: bindings.host.listFacets(agentSkillManualFacet).flatMap(({ packageId, implementation }) =>
            implementation.documentDigest && bindings.manualPackageIds?.includes(packageId) ? [{
              packageId, documentDigest: implementation.documentDigest, originTrust: implementation.originTrust
            }] : []),
          scoped: getScopedRecovery?.()
        });
        const saved = structuredClone({ ...checkpoint, recoveryContext });
        this.backing?.saveSuspendedCheckpoint?.(saved);
        this.pending.set(saved.checkpointId, { checkpoint: saved, dependencies });
      },
      loadSuspendedCheckpoint: id => this.pending.get(id)?.checkpoint ?? this.backing?.loadSuspendedCheckpoint?.(id),
      claimSuspendedCheckpoint: (id, decision) => {
        if (this.backing?.claimSuspendedCheckpoint) return this.backing.claimSuspendedCheckpoint(id, decision);
        const json = JSON.stringify(decision);
        const existing = this.decisions.get(id);
        if (existing && (existing.running || existing.json !== json)) return false;
        this.decisions.set(id, { json, running: true });
        return true;
      },
      releaseSuspendedCheckpoint: id => {
        this.backing?.releaseSuspendedCheckpoint?.(id);
        const existing = this.decisions.get(id);
        if (existing) existing.running = false;
      },
      saveSuspendedResult: (id, result) => this.backing?.saveSuspendedResult?.(id, result),
      loadSuspendedResult: id => this.backing?.loadSuspendedResult?.(id),
      deleteSuspendedCheckpoint: id => {
        this.backing?.deleteSuspendedCheckpoint?.(id);
        this.pending.delete(id);
        this.decisions.delete(id);
      }
    };
  }
}
