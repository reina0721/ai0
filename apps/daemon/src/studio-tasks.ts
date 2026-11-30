import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AgentRound } from "@kernelbrand/protocol";
import { ServiceBindingError } from "@kernelbrand/sdk";
import { bindStudioTaskAction } from "./task-executors.js";
import {
  isKnowledgeExecutor,
  knowledgeExecutor,
  knowledgeReceiptMatchesQuery,
  knowledgeSearchPrompt,
  knowledgeSearchTool,
  knowledgeTaskActionPolicy,
  projectKnowledgeTaskReceipt
} from "./knowledge-task-executor.js";
import {
  isTaskExecutionApproved,
  taskExecutionApprovalDigest,
  readConsoleStudioConfig,
  type CoWorkTaskEntry,
  type StoredEventLogEntry,
  type SubAgentEntry,
  type InstanceConsoleStudioConfig
} from "@kernelbrand/storage";
import type { KernelBrandDaemonRuntime } from "./index.js";
import { updateStudioConfig } from "./studio-config.js";

const activeDispatches = new WeakMap<AbortSignal, Set<string>>();

const reviewLabel = "执行结果未知，等待核查";

function selectedTaskExecutor(agent: SubAgentEntry, requirement: CoWorkTaskEntry["completionRequirement"]) {
  const loop = agent.executionMode === "agent_tool_loop";
  if (loop && !requirement) return { ok: false, error: "TASK_COMPLETION_REQUIREMENT_REQUIRED" } as const;
  if (requirement === "text") {
    if (!loop) return { ok: false, error: "TASK_EXECUTOR_MISMATCH" } as const;
    return { ok: true, ref: undefined } as const;
  }
  const ref = agent.executor ?? (loop ? knowledgeExecutor : undefined);
  if (requirement === "knowledge_search" && (!isKnowledgeExecutor(ref) || !agent.allowedTools.includes(knowledgeSearchTool))) {
    return { ok: false, error: "TASK_EXECUTOR_MISMATCH" } as const;
  }
  return { ok: true, ref } as const;
}

function eventPayload(event: StoredEventLogEntry): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(event.payload_json);
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // A missing or unreadable payload cannot substantiate completion.
  }
  return {};
}

function matchesStudioClaim(task: CoWorkTaskEntry, claim: StoredEventLogEntry, evidence: StoredEventLogEntry): boolean {
  if (claim.source_channel_id !== "studio.task" || claim.principal_trust !== "owner_verified" ||
      evidence.source_channel_id !== "studio.task" || evidence.event_category !== "action_episode_completed" ||
      !evidence.summary_text.trim()) return false;
  const approved = eventPayload(claim);
  const receipt = eventPayload(evidence);
  if (approved.task_id !== task.id || receipt.task_id !== task.id || approved.title !== task.title) return false;
  // Older direct services recorded their source and executor but did not store a claim ID.
  if (!approved.approval_digest) {
    return !!task.approvedExecutor && evidence.principal_id === "executor:" + task.approvedExecutor.provider &&
      isDeepStrictEqual(approved.executor, task.approvedExecutor) && isDeepStrictEqual(receipt.executor, approved.executor);
  }
  if (approved.approval_digest !== task.approvedRequestDigest ||
      receipt.claim_id !== claim.event_id || receipt.completion_requirement !== task.completionRequirement ||
      receipt.completion_requirement !== approved.completion_requirement) return false;
  if (task.completionRequirement === "text") return evidence.principal_id === "subagent:" + task.subAgentId;
  if (!task.approvedExecutor || evidence.principal_id !== "executor:" + task.approvedExecutor.provider ||
      !isDeepStrictEqual(approved.executor, task.approvedExecutor) || !isDeepStrictEqual(receipt.executor, approved.executor) ||
      typeof receipt.call_id !== "string" || !receipt.call_id.length ||
      (approved.mode === "service_executor" && receipt.call_id !== claim.event_id)) return false;
  if (!isKnowledgeExecutor(task.approvedExecutor)) return true;
  return knowledgeReceiptMatchesQuery(receipt, approved.title);
}

export function readStudioSearchReceipt(runtime: KernelBrandDaemonRuntime, task: CoWorkTaskEntry) {
  if (task.status !== "completed" || task.completionRequirement !== "knowledge_search" ||
      task.evidenceId !== "evt_task_" + task.id) return;
  const claim = runtime.storage.getEventById("evt_task_claim_" + task.id);
  const evidence = runtime.storage.getEventById(task.evidenceId);
  if (!claim || !evidence || evidence.redacted_at_ts_ms != null || !matchesStudioClaim(task, claim, evidence)) return;
  return projectKnowledgeTaskReceipt(eventPayload(evidence));
}

function projectStudioTask(runtime: KernelBrandDaemonRuntime, task: CoWorkTaskEntry): boolean {
  const claimId = "evt_task_claim_" + task.id;
  const claim = runtime.storage.getEventById(claimId);
  if (!claim || activeDispatches.get(runtime.archiveSignal)?.has(task.id)) return false;
  const evidenceId = "evt_task_" + task.id;
  const evidence = runtime.storage.getEventById(evidenceId);
  const worker = runtime.liveAgent.taskWorker;
  if (evidence && matchesStudioClaim(task, claim, evidence)) {
    const historicalService = !eventPayload(claim).approval_digest && !worker.getTask(task.id);
    if (historicalService || worker.completeVerifiedTask(task.id, evidenceId, evidence.summary_text)) {
      if (task.status === "completed" && task.evidenceId === evidenceId && task.outputSummary === evidence.summary_text) return false;
      task.status = "completed";
      task.currentStep = task.totalSteps;
      task.stepLabel = "执行回执已记录";
      task.outputSummary = evidence.summary_text;
      task.evidenceId = evidenceId;
      return true;
    }
  }
  worker.markTaskExecutionForReview(task.id, reviewLabel);
  if (task.status === "paused" && task.stepLabel === reviewLabel && !task.evidenceId) return false;
  task.status = "paused";
  task.stepLabel = reviewLabel;
  delete task.evidenceId;
  return true;
}

export function reconcileStudioTasks(runtime: KernelBrandDaemonRuntime) {
  const config = readConsoleStudioConfig(runtime.instanceDir);
  let changed = false;
  for (const task of config.agency.activeTasks) {
    if (task.status === "completed" || task.status === "waiting_approval") continue;
    if (projectStudioTask(runtime, task)) changed = true;
  }
  if (changed) updateStudioConfig(runtime, { agency: { activeTasks: config.agency.activeTasks } });
}

export async function dispatchOrAdvanceCoWorkTask(
  runtime: KernelBrandDaemonRuntime,
  input: {
    action: "create" | "approve" | "complete" | "execute" | "pause";
    taskId?: string;
    title?: string;
    subAgentId?: string;
    completionRequirement?: CoWorkTaskEntry["completionRequirement"];
  }
) {
  const studio = readConsoleStudioConfig(runtime.instanceDir);
  const tasks = studio.agency.activeTasks;
  const nowMs = runtime.virtualClock.nowMs();
  if (input.action === "create") {
    const subAgent = studio.agency.subAgents.find(
      (agent) => agent.enabled && (!input.subAgentId || agent.id === input.subAgentId)
    );
    if (!subAgent) return { ok: false, error: "SUBAGENT_UNAVAILABLE" };
    const completionRequirement = input.completionRequirement ??
      (subAgent.executionMode === "service_executor" && isKnowledgeExecutor(subAgent.executor) ? "knowledge_search" : undefined);
    const selection = selectedTaskExecutor(subAgent, completionRequirement);
    if (!selection.ok) return selection;
    const title = (input.title ?? "协助整理项目文档并提炼 3 条核心建议").trim();
    if (!title) return { ok: false, error: "TASK_TITLE_REQUIRED" };
    const newTask: CoWorkTaskEntry = {
      id: "task_" + randomUUID(),
      title,
      subAgentId: subAgent.id,
      completionRequirement,
      status: "waiting_approval",
      currentStep: 0,
      totalSteps: 1,
      stepLabel: "等待批准",
      riskLevel: "needs_owner_confirm",
      createdAt: "刚刚",
      outputSummary: ""
    };
    tasks.unshift(newTask);
    const saved = updateStudioConfig(runtime, { agency: { activeTasks: tasks } });
    runtime.adminServer.broadcastTelemetry("[AGENCY]", { action: "task_created", task: newTask }, "live", nowMs);
    return { ok: true, task: newTask, studioConfig: saved };
  }

  const target = tasks.find((task) => task.id === input.taskId);
  if (!target) return { ok: false, error: "TASK_NOT_FOUND" };
  if (input.action === "complete") return { ok: false, error: "EXECUTION_RESULT_REQUIRED" };
  const agent = studio.agency.subAgents.find((agent) => agent.id === target.subAgentId && agent.enabled);
  if (input.action === "execute") return executeStudioTask(runtime, studio, target, agent);
  const claimId = "evt_task_claim_" + target.id;
  if (input.action !== "approve" && input.action !== "pause") return { ok: false, error: "UNKNOWN_TASK_ACTION" };
  if (target.status === "completed") return { ok: false, error: "TASK_ALREADY_COMPLETED" };
  if (runtime.storage.getEventById(claimId)) return { ok: false, error: "TASK_ALREADY_DISPATCHED" };
  if (input.action === "approve") {
    if (!agent) return { ok: false, error: "SUBAGENT_UNAVAILABLE" };
    const requirement = input.completionRequirement ?? target.completionRequirement;
    const selection = selectedTaskExecutor(agent, requirement);
    if (!selection.ok) return selection;
    target.completionRequirement = requirement;
    target.approvedExecutor = selection.ref;
    target.approvedRequestDigest = taskExecutionApprovalDigest(target, agent);
    target.status = "queued";
    target.stepLabel = "已批准，等待执行器";
  } else {
    delete target.approvedExecutor;
    delete target.approvedRequestDigest;
    target.status = "paused";
    target.stepLabel = "已暂停";
  }
  return { ok: true, task: target, studioConfig: updateStudioConfig(runtime, { agency: { activeTasks: tasks } }) };
}

async function executeStudioTask(
  runtime: KernelBrandDaemonRuntime,
  studio: InstanceConsoleStudioConfig,
  target: CoWorkTaskEntry,
  agent: SubAgentEntry | undefined
) {
  const tasks = studio.agency.activeTasks;
  const taskWorker = runtime.liveAgent.taskWorker;
  const nowMs = runtime.virtualClock.nowMs();
  const claimId = "evt_task_claim_" + target.id;
  const evidenceId = "evt_task_" + target.id;
  const existingClaim = runtime.storage.getEventById(claimId);
  if (existingClaim) {
    if (target.status === "completed" && !target.completionRequirement && target.evidenceId === evidenceId &&
        runtime.storage.getEventById(evidenceId) && !eventPayload(existingClaim).approval_digest) {
      return { ok: true, task: target, studioConfig: studio };
    }
    const changed = projectStudioTask(runtime, target);
    const config = changed ? updateStudioConfig(runtime, { agency: { activeTasks: tasks } }) : studio;
    return target.status === "completed" && target.evidenceId === evidenceId && runtime.storage.getEventById(evidenceId)
      ? { ok: true, task: target, studioConfig: config }
      : { ok: false, error: "TASK_CLAIMED_WITHOUT_RECEIPT" };
  }
  if (target.status !== "queued") return { ok: false, error: "TASK_NOT_QUEUED" };
  if (!agent) return { ok: false, error: "NO_TASK_EXECUTOR" };
  const loop = agent.executionMode === "agent_tool_loop";
  const requirement = target.completionRequirement;
  if (loop && !requirement) return { ok: false, error: "TASK_COMPLETION_REQUIREMENT_REQUIRED" };
  if (!isTaskExecutionApproved(target, agent)) return { ok: false, error: "EXECUTOR_APPROVAL_REQUIRED" };
  const adapter = loop ? runtime.createStudioTaskModelAdapter(agent.modelInstanceId) : undefined;
  if (loop && !adapter) return { ok: false, error: "TASK_MODEL_UNAVAILABLE" };
  const ref = target.approvedExecutor;
  const taskInput = { taskId: target.id, title: target.title, subAgentId: agent.id, allowedTools: agent.allowedTools };
  let action: ReturnType<typeof bindStudioTaskAction> | undefined;
  if (!loop || requirement === "knowledge_search") {
    if (!ref || (requirement === "knowledge_search" && !isKnowledgeExecutor(ref))) return { ok: false, error: "NO_TASK_EXECUTOR" };
    try {
      action = bindStudioTaskAction(runtime, ref, taskInput, isKnowledgeExecutor(ref) ? knowledgeTaskActionPolicy(loop) : undefined);
    } catch (error) {
      if (error instanceof ServiceBindingError) return { ok: false, error: "EXECUTOR_" + error.reason.status.toUpperCase() };
      throw error;
    }
  }
  const archive = runtime.archiveSignal;
  const signal = action ? AbortSignal.any([archive, action.signal]) : archive;
  const live = () => {
    if (signal.aborted) return false;
    const agency = readConsoleStudioConfig(runtime.instanceDir).agency;
    const task = agency.activeTasks.find((item) => item.id === target.id);
    const subAgent = agency.subAgents.find((item) => item.id === agent.id);
    return task?.status === "running" && task.approvedRequestDigest === target.approvedRequestDigest && isTaskExecutionApproved(task, subAgent);
  };
  const event = {
    wall_ts_ms: Date.now(),
    virtual_ts_ms: nowMs,
    source_channel_id: "studio.task",
    audience_scope: "only_owner",
    venue_type: "internal_background",
    modality: "text",
    state_rev_after: runtime.coordinator.getSnapshot().state_rev,
    active_modules_mask: 31
  } as const;
  try {
    runtime.storage.appendEvent({
      ...event,
      event_id: claimId,
      event_category: "config_or_ablation_changed",
      principal_id: "owner:local",
      principal_trust: "owner_verified",
      summary_text: "已派发，等待执行回执",
      payload_json: JSON.stringify({
        task_id: target.id, title: target.title, mode: agent.executionMode,
        executor: ref, completion_requirement: requirement, approval_digest: target.approvedRequestDigest
      })
    });
  } catch (error) {
    if (runtime.storage.getEventById(claimId)) return { ok: false, error: "TASK_CLAIMED_WITHOUT_RECEIPT" };
    throw error;
  }
  const inflight = activeDispatches.get(archive) ?? new Set<string>();
  activeDispatches.set(archive, inflight);
  inflight.add(target.id);
  try {
    target.status = "running";
    target.stepLabel = "已派发，等待执行回执";
    updateStudioConfig(runtime, { agency: { activeTasks: tasks } });
    taskWorker.startTask({
      task_id: target.id,
      goal: target.title,
      source_event_id: claimId,
      principal: "owner_verified",
      audience_scope: "only_owner",
      capability_risk: "high_side_effect_privileged",
      steps: [{ step_title: target.title }]
    });
    taskWorker.approveTask(target.id);
    const verifyGoal = (rounds: readonly AgentRound[]) =>
      live() && (action ? Boolean(action.match(rounds)) : Boolean(rounds.at(-1)?.text.trim()));
    let rounds: readonly AgentRound[];
    if (loop) {
      const result = await runtime.liveAgent.executeAsyncGoalTask({
        taskId: target.id,
        scope: runtime.liveAgent.createToolScope({
          sessionId: "task:" + target.id, principalId: "owner:local", principalTrust: "owner_verified", audience: "only_owner"
        }),
        inputs: [
          ...(agent.systemPrompt ? [{ role: "developer_frame" as const, content: agent.systemPrompt, source: "studio.subagent" }] : []),
          ...(action ? [{ role: "developer_frame" as const, content: knowledgeSearchPrompt, source: "studio.task" }] : []),
          { role: "user", content: target.title, source: "studio.task" }
        ],
        adapter,
        manualPackageIds: agent.skillIds.map((skillId) => `carrier:skill:${skillId}`),
        allowedTools: agent.allowedTools,
        hostTools: action ? [{ definition: action.definition, isLive: live }] : [],
        highRiskOwnerApproved: true,
        maxSteps: agent.maxSteps,
        signal,
        verifyGoal,
        deferCompletion: true
      });
      if (!result.readyToComplete) throw new Error("TASK_RECEIPT_UNVERIFIED");
      rounds = result.report.rounds;
    } else {
      if (!action) throw new Error("NO_TASK_EXECUTOR");
      const report = await taskWorker.executeApprovedAction({
        signal,
        verifyGoal,
        action: {
          call: { kind: "tool", id: claimId, name: action.definition.name, input: {} },
          live,
          definition: action.definition
        }
      });
      if (report.goalVerification !== "verified") throw new Error("TASK_RECEIPT_UNVERIFIED");
      rounds = report.rounds;
    }
    const matched = action?.match(rounds);
    if (!live() || (action && !matched)) throw new Error("TASK_RECEIPT_UNVERIFIED");
    const summary = matched?.receipt.summary ?? rounds.at(-1)?.text.trim();
    if (!summary) throw new Error("TASK_TEXT_REQUIRED");
    runtime.storage.appendEvent({
      ...event,
      event_id: evidenceId,
      event_category: "action_episode_completed",
      wall_ts_ms: Date.now(),
      virtual_ts_ms: runtime.virtualClock.nowMs(),
      principal_id: ref ? "executor:" + ref.provider : "subagent:" + agent.id,
      principal_trust: "tool_output",
      summary_text: summary,
      payload_json: JSON.stringify({
        ...matched?.receipt.evidence,
        task_id: target.id,
        claim_id: claimId,
        call_id: matched?.callId,
        executor: ref,
        completion_requirement: requirement
      })
    });
  } catch (error) {
    if (archive.aborted) return { ok: false, error: "EXECUTOR_RESULT_UNKNOWN" };
    runtime.adminServer.broadcastTelemetry("[AGENCY]", {
      taskId: target.id,
      action: "task_unverified",
      reason: error instanceof Error ? error.message : String(error)
    }, "live", nowMs);
  } finally {
    inflight.delete(target.id);
  }
  const activeTasks = readConsoleStudioConfig(runtime.instanceDir).agency.activeTasks;
  const settled = activeTasks.find((item) => item.id === target.id);
  if (!settled) return { ok: false, error: "TASK_NOT_FOUND" };
  projectStudioTask(runtime, settled);
  const saved = updateStudioConfig(runtime, { agency: { activeTasks } });
  return settled.status === "completed" ? { ok: true, task: settled, studioConfig: saved } : { ok: false, error: "EXECUTOR_RESULT_UNKNOWN" };
}
