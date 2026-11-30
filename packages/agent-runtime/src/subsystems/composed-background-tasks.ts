import { randomUUID } from "node:crypto";
import type { AgencyTaskRecord, AgencyTaskWorker, ToolLoopTaskExecutionOptions, ToolLoopTaskExecutionResult } from "@kernelbrand/cognition-core";
import type { AgentModelAdapter, AgentToolScope, AudienceScope, CapabilityRisk, PrincipalTrust, SubagentDelegationParams, TaintLevel } from "@kernelbrand/protocol";
import type { ObservedMemorySourceEvent } from "./composed-memory.js";
import { ContinuableSubagents, type ContinuableSubagentOptions, type SubagentParent } from "./continuable-subagents.js";

interface BackgroundTaskOptions extends ContinuableSubagentOptions {
  taskWorker: AgencyTaskWorker;
  storedEvents: Map<string, ObservedMemorySourceEvent>;
}

export class ComposedBackgroundTasks {
  private readonly subagents: ContinuableSubagents;

  constructor(private readonly options: BackgroundTaskOptions) {
    this.subagents = new ContinuableSubagents(options);
  }

  spawnBackgroundSubagent(params: SubagentDelegationParams, parent: SubagentParent) {
    return this.subagents.spawn(params, parent);
  }

  delegateSubagent(params: SubagentDelegationParams, signal: AbortSignal, parent: SubagentParent) {
    return this.subagents.delegate(params, signal, parent);
  }

  listBackgroundSubagents(scope: AgentToolScope) { return this.subagents.list(scope); }
  getBackgroundSubagent(scope: AgentToolScope, id: string) { return this.subagents.get(scope, id); }
  sendSubagentMessage(parent: SubagentParent, id: string, content: string) { return this.subagents.send(parent, id, content); }
  cancelBackgroundSubagent(scope: AgentToolScope, id: string) { return this.subagents.cancel(scope, id); }
  takeCompletionNotices(scope: AgentToolScope) { return this.subagents.notices(scope); }
  updateSubagentPlan(...args: Parameters<ContinuableSubagents["updatePlan"]>) { return this.subagents.updatePlan(...args); }

  startAsyncGoalTask(params: {
    taskId?: string;
    goal: string;
    sourceEventId: string;
    principal?: PrincipalTrust;
    audienceScope?: AudienceScope;
    capabilityRisk?: CapabilityRisk;
    triggerTaintLevel?: TaintLevel;
    basedOnMemoryIds?: readonly string[];
    steps?: Array<{ step_title: string; actuator_or_tool_id?: string }>;
  }): AgencyTaskRecord {
    if (!this.options.storedEvents.has(params.sourceEventId)) {
      this.options.storedEvents.set(params.sourceEventId, {
        event_id: params.sourceEventId,
        redacted_at_ts_ms: null,
        principal_trust: params.principal ?? "owner_verified",
        summary_text: params.goal
      });
    }
    return this.options.taskWorker.startTask({
      task_id: params.taskId ?? `task_${randomUUID()}`,
      goal: params.goal,
      source_event_id: params.sourceEventId,
      principal: params.principal ?? "owner_verified",
      audience_scope: params.audienceScope ?? "only_owner",
      capability_risk: params.capabilityRisk ?? "low_read_and_scoped_write",
      trigger_taint_level: params.triggerTaintLevel,
      ...(params.basedOnMemoryIds && params.basedOnMemoryIds.length > 0
        ? { based_on_memory_ids: [...params.basedOnMemoryIds] }
        : {}),
      steps: params.steps ?? [{ step_title: params.goal }]
    });
  }

  approveAsyncGoalTask(taskId: string): AgencyTaskRecord {
    return this.options.taskWorker.approveTask(taskId);
  }

  cancelAsyncGoalTask(taskId: string): AgencyTaskRecord {
    return this.options.taskWorker.cancelTask(taskId);
  }

  executeAsyncGoalTask(
    options: Omit<ToolLoopTaskExecutionOptions, "modelPackageId" | "adapter" | "model"> & {
      modelPackageId?: string;
      adapter?: AgentModelAdapter;
      model?: AgentModelAdapter["model"];
    }
  ): Promise<ToolLoopTaskExecutionResult> {
    const selection = this.options.getSelection();
    return this.options.taskWorker.executeToolLoopTask({
      ...options,
      idempotencyLedger: options.idempotencyLedger ?? this.options.idempotencyLedger,
      modelPackageId: options.modelPackageId ?? selection.modelPackageId ?? selection.modelPackageIds?.[0],
      adapter: options.adapter ?? selection.adapter,
      model: options.model ?? selection.modelFn
    });
  }

  resumeAsyncGoalTask(taskId: string): AgencyTaskRecord {
    return this.options.taskWorker.resumeInterruptedTask(taskId);
  }

  stop(): void { this.subagents.stop(); }

  drain(): Promise<void> { return this.subagents.drain(); }

  hasPendingSubagents(): boolean { return this.subagents.hasPending(); }

  closeScope(scope: AgentToolScope): Promise<void> { return this.subagents.closeScope(scope); }

  clear(): void { this.stop(); }
}
