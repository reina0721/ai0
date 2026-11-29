import { randomUUID } from "node:crypto";
import { runAgentTurn, selectAgentModel, type AgentBindings, type AgentCore, type AgentOptions } from "@ai0/agent-core";
import type { AgencyTaskRecord, AgencyTaskWorker, CapabilityPolicyGate, ToolLoopTaskExecutionOptions, ToolLoopTaskExecutionResult } from "@ai0/cognition-core";
import type { ExtensionHostView } from "@ai0/extension-core";
import { sameAgentToolScope, type AgentModelAdapter, type AgentToolScope, type AudienceScope, type CapabilityRisk, type PrincipalTrust, type TaintLevel } from "@ai0/protocol";
import type { ToolRoutingMode } from "../kernel/agent-loop.js";
import type { ObservedMemorySourceEvent } from "./composed-memory.js";
import { INTRINSIC_TOOLS_PACKAGE_ID, type BackgroundSubagentRecord, type SubagentDelegationParams, type SubagentDelegationResult, type SubagentMailboxMessage } from "./intrinsic-tools.js";

interface InternalBackgroundSubagent {
  readonly subagentId: string;
  readonly owner: AgentToolScope;
  readonly task: string;
  readonly controller: AbortController;
  status: "running" | "completed" | "failed" | "cancelled";
  readonly inbox: SubagentMailboxMessage[];
  readonly outbox: SubagentMailboxMessage[];
  result?: SubagentDelegationResult;
  error?: string;
  readonly startedAtMs: number;
  finishedAtMs?: number;
  completionNoticePending: boolean;
}

interface BackgroundTaskOptions {
  clock: { nowMs(): number };
  host: ExtensionHostView;
  taskWorker: AgencyTaskWorker;
  policyGate: CapabilityPolicyGate;
  idempotencyLedger: AgentCore["idempotencyLedger"];
  artifactStore: AgentCore["artifactStore"];
  storedEvents: Map<string, ObservedMemorySourceEvent>;
  systemInvariant: string;
  maxSteps: number;
  getSelection(): {
    modelPackageId?: string;
    modelPackageIds?: readonly string[];
    adapter?: AgentModelAdapter;
    modelFn?: AgentModelAdapter["model"];
    developerInstructions?: string;
    allowedTools?: readonly string[];
    toolRoutingMode: ToolRoutingMode;
    highRiskOwnerApproved: boolean;
    allowsTool?: AgentBindings["allowsTool"];
  };
}

export class ComposedBackgroundTasks {
  private readonly backgroundSubagents = new Map<string, InternalBackgroundSubagent>();

  constructor(private readonly options: BackgroundTaskOptions) {}

  private toPublicSubagentRecord(internal: InternalBackgroundSubagent): BackgroundSubagentRecord {
    return {
      subagentId: internal.subagentId,
      parentSessionId: internal.owner.sessionId,
      task: internal.task,
      status: internal.status,
      inbox: structuredClone(internal.inbox),
      outbox: structuredClone(internal.outbox),
      ...(internal.result ? { result: structuredClone(internal.result) } : {}),
      ...(internal.error ? { error: internal.error } : {}),
      startedAtMs: internal.startedAtMs,
      ...(internal.finishedAtMs !== undefined ? { finishedAtMs: internal.finishedAtMs } : {})
    };
  }

  spawnBackgroundSubagent(
    params: SubagentDelegationParams,
    options: { scope: AgentToolScope; taint: TaintLevel; eventId?: string; notifyViaAmbient?: boolean; lifetime?: AbortSignal }
  ): BackgroundSubagentRecord {
    const subagentId = `sub_${randomUUID()}`;
    options.lifetime?.throwIfAborted();
    const nowMs = this.options.clock.nowMs();
    const controller = new AbortController();

    const record: InternalBackgroundSubagent = {
      subagentId,
      owner: Object.freeze({ ...options.scope }),
      task: params.task,
      controller,
      status: "running",
      inbox: [],
      outbox: [],
      startedAtMs: nowMs,
      completionNoticePending: false
    };
    this.backgroundSubagents.set(subagentId, record);

    const signal = options.lifetime ? AbortSignal.any([controller.signal, options.lifetime]) : controller.signal;
    const cancel = () => this.cancelBackgroundSubagent(options.scope, subagentId);
    options.lifetime?.addEventListener("abort", cancel, { once: true });
    void this.delegateSubagent(params, signal, options, subagentId, () => this.takeMail(record))
      .then((res) => {
        if (record.status === "cancelled") return;
        record.status = "completed";
        record.result = res;
        record.finishedAtMs = this.options.clock.nowMs();
        record.outbox.push({
          messageId: `msg_${randomUUID()}`,
          from: "subagent",
          content: res.summary,
          createdAtMs: record.finishedAtMs
        });
        record.completionNoticePending = options.notifyViaAmbient !== false;
      })
      .catch((err) => {
        if (record.status === "cancelled") return;
        record.status = "failed";
        record.error = err instanceof Error ? err.message : String(err);
        record.finishedAtMs = this.options.clock.nowMs();
      }).finally(() => options.lifetime?.removeEventListener("abort", cancel));

    return this.toPublicSubagentRecord(record);
  }

  listBackgroundSubagents(scope: AgentToolScope): readonly BackgroundSubagentRecord[] {
    return [...this.backgroundSubagents.values()].filter(item => sameAgentToolScope(item.owner, scope))
      .map(item => this.toPublicSubagentRecord(item));
  }

  private getOwnedSubagent(scope: AgentToolScope, subagentId: string): InternalBackgroundSubagent | undefined {
    const item = this.backgroundSubagents.get(subagentId);
    return item && sameAgentToolScope(item.owner, scope) ? item : undefined;
  }

  getBackgroundSubagent(scope: AgentToolScope, subagentId: string): BackgroundSubagentRecord | undefined {
    const item = this.getOwnedSubagent(scope, subagentId);
    return item ? this.toPublicSubagentRecord(item) : undefined;
  }

  sendSubagentMessage(scope: AgentToolScope, subagentId: string, content: string): BackgroundSubagentRecord {
    const item = this.getOwnedSubagent(scope, subagentId);
    if (!item) {
      throw new Error(`Unknown background subagent: ${subagentId}`);
    }
    if (item.status !== "running") throw new Error("SUBAGENT_ALREADY_FINISHED");
    if (!content.trim() || content.length > 4096) throw new Error("INVALID_SUBAGENT_MESSAGE");
    if (item.inbox.length >= 128) throw new Error("SUBAGENT_MAILBOX_FULL");
    item.inbox.push({
      messageId: `msg_${randomUUID()}`,
      from: "parent",
      content,
      createdAtMs: this.options.clock.nowMs()
    });
    return this.toPublicSubagentRecord(item);
  }

  cancelBackgroundSubagent(scope: AgentToolScope, subagentId: string): BackgroundSubagentRecord {
    const item = this.getOwnedSubagent(scope, subagentId);
    if (!item) {
      throw new Error(`Unknown background subagent: ${subagentId}`);
    }
    if (item.status === "running") {
      item.status = "cancelled";
      item.finishedAtMs = this.options.clock.nowMs();
      item.controller.abort(new Error("Background subagent cancelled"));
    }
    return this.toPublicSubagentRecord(item);
  }

  private takeMail(record: InternalBackgroundSubagent): ReturnType<NonNullable<AgentOptions["takeStepInputs"]>> {
    const pending = record.inbox.filter(message => message.enteredRequestAtMs === undefined);
    return {
      inputs: pending.map(message => ({
        id: message.messageId,
        source: "agent.subagent_mailbox",
        version: "1",
        role: "user",
        content: message.content
      })),
      onIncluded: ids => {
        for (const message of pending) {
          if (ids.includes(message.messageId)) message.enteredRequestAtMs ??= this.options.clock.nowMs();
        }
      }
    };
  }

  takeCompletionNotices(scope: AgentToolScope): ReturnType<NonNullable<AgentOptions["takeStepInputs"]>> {
    const ready = [...this.backgroundSubagents.values()].filter(item => item.completionNoticePending && sameAgentToolScope(item.owner, scope));
    return {
      inputs: ready.map(item => ({
        id: item.subagentId,
        source: "agent.subagent_mailbox",
        version: "1",
        role: "untrusted_observation",
        content: `[Subagent ${item.subagentId} completed] ${item.result!.summary.slice(0, 240)}`
      })),
      onIncluded: ids => {
        for (const item of ready) {
          if (ids.includes(item.subagentId)) item.completionNoticePending = false;
        }
      }
    };
  }

  async delegateSubagent(
    params: SubagentDelegationParams,
    signal: AbortSignal,
    parent: { scope: AgentToolScope; taint: TaintLevel; eventId?: string },
    subagentId = `sub_${randomUUID()}`,
    takeStepInputs?: AgentOptions["takeStepInputs"]
  ): Promise<SubagentDelegationResult> {
    const { audience: audienceScope, principalTrust } = parent.scope;

    // Resolve the parent's authorized model adapter before narrowing the subagent's extension view,
    // so setting allowNetwork: false on the subagent blocks external web/tool sockets without breaking inference.
    const selection = this.options.getSelection();
    let resolvedAdapter = selection.adapter;
    if (!resolvedAdapter && !selection.modelFn && (selection.modelPackageId || (selection.modelPackageIds?.length ?? 0) > 0)) {
      resolvedAdapter = selectAgentModel(
        {
          host: this.options.host,
          ...(selection.modelPackageId ? { modelPackageId: selection.modelPackageId } : {}),
          ...(selection.modelPackageIds ? { modelPackageIds: selection.modelPackageIds } : {}),
          audience: audienceScope
        },
        undefined
      ).adapter;
    }

    const scopedHost = this.options.host.createScopedView({
      scopeId: subagentId,
      ...(params.allowedPackages ? { allowedPackages: params.allowedPackages } : {}),
      deniedPackages: [INTRINSIC_TOOLS_PACKAGE_ID, ...(params.deniedPackages ?? [])],
      allowedFacets: ["agent.tool_provider", "agent.context_contributor", "agent.skill_manual"],
      audienceCeiling: audienceScope,
      allowNetwork: params.allowNetwork === true
    });

    const subResult = await runAgentTurn({
      inputs: [
        {
          id: "subagent_safety_invariant",
          source: "host.safety",
          version: "1",
          role: "system_invariant",
          content: this.options.systemInvariant
        },
        ...(selection.developerInstructions
          ? [
              {
                id: "subagent_developer_frame",
                source: "host.developer",
                version: "1",
                role: "developer_frame" as const,
                content: selection.developerInstructions
              }
            ]
          : []),
        {
          id: "subagent_task",
          source: "agent.delegate_subagent",
          version: "1",
          role: "user",
          content: params.task
        }
      ],
      signal,
      takeStepInputs,
      maxSteps: params.maxSteps ?? Math.min(8, this.options.maxSteps),
      adapter: resolvedAdapter,
      model: resolvedAdapter ? undefined : selection.modelFn,
      bindings: {
        host: scopedHost,
        audience: audienceScope,
        initialTaint: parent.taint,
        toolScope: { ...parent.scope, sessionId: subagentId },
        sourceEventId: parent.eventId,
        artifactStore: this.options.artifactStore,
        allowsTool: (packageId, name, meta) => {
          const { allowedTools, toolRoutingMode, highRiskOwnerApproved, allowsTool } = selection;
          if (allowsTool && !allowsTool(packageId, name, meta)) return false;
          if (allowedTools && !allowedTools.includes(name)) return false;
          if (params.allowedTools && !params.allowedTools.includes(name)) return false;
          const effectiveRisk: CapabilityRisk = meta.capabilityRisk ?? "high_side_effect_privileged";
          if (toolRoutingMode === "dual_speed_w1_w2" && effectiveRisk !== "read_only_safe") {
            return false;
          }
          const decision = this.options.policyGate.evaluate(principalTrust, audienceScope, effectiveRisk, meta.activeTurnTaint);
          if (decision === "ALLOW" || decision === "ALLOW_REDACTED") return true;
          if (decision === "REQUIRE_OWNER_CONFIRM") return highRiskOwnerApproved;
          return false;
        }
      }
    });

    const summary =
      typeof subResult.output === "string"
        ? subResult.output
        : subResult.output !== undefined
          ? JSON.stringify(subResult.output)
          : (subResult.rounds.at(-1)?.text ?? "");
    const toolCallsExecuted = subResult.rounds.reduce((sum, round) => sum + round.receipts.length, 0);
    return {
      summary,
      stopReason: subResult.stopReason,
      rounds: subResult.rounds.length,
      toolCallsExecuted,
      goalVerification: subResult.goalVerification
    };
  }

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

  stop(): void {
    for (const sub of this.backgroundSubagents.values()) {
      if (sub.status === "running") {
        sub.status = "cancelled";
        sub.finishedAtMs = this.options.clock.nowMs();
        sub.controller.abort(new Error("Runtime stopped"));
      }
    }
  }

  clear(): void {
    this.stop();
    this.backgroundSubagents.clear();
  }
}
