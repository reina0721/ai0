import { randomUUID } from "node:crypto";
import {
  AgentToolCallSchema,
  AgentToolResultSchema,
  type AgentContextProvenanceStamp,
  type AgentExecutionGuard,
  type AgentExecutionGuardDecision,
  type AgentHistoryCompaction,
  type AgentModelAdapter,
  type AgentModelEvent,
  type AgentOutputProfile,
  type AgentPromptInput,
  type AgentReplayTurn,
  type AgentRound,
  type AgentStepManifest,
  type AgentStreamLifecycleEvent,
  type AgentToolAdvertisement,
  type AgentToolCall,
  type AgentToolDefinition,
  type AgentToolExecutionContext,
  type AgentToolResult,
  type AgentTurnReport,
  type AgentUsageLedger,
  type AgentUsageEntry,
  type AgentUserQuestionItem,
  type ApprovalResumeDecision,
  type AudienceScope,
  type PreparedAgentRequest,
  type SuspendedStepReceiptEntry,
  type SuspendedTurnCheckpoint,
  type TaintLevel,
  validateAgentUserQuestionAnswers
} from "@kernelbrand/protocol";
import { effectiveRunTokenBudget, RunTokenLedger } from "./token-usage.js";
import { abortable } from "./abortable.js";
import { assembleKernelStep } from "./authority-lanes.js";
import { createLoopHygieneGuard, type LoopHygieneGuardConfig } from "./execution-hygiene-guard.js";
import { pendingToolReconciliation, requiresToolReconciliation } from "./idempotency-ledger.js";

export type ModelEvent = AgentModelEvent;
export type AgentDriver = (output: {
  step: number;
  text: string;
  calls: readonly AgentToolCall[];
  rounds: readonly AgentRound[];
  signal: AbortSignal;
}) => "finish" | "execute_tools" | "continue";

export const singleStepDriver: AgentDriver = () => "finish";
export const toolLoopDriver: AgentDriver = ({ calls }) => (calls.length ? "execute_tools" : "finish");

export interface KernelSelectedModel {
  adapter: AgentModelAdapter;
  identity: { id: string; generation?: number };
  live(): boolean;
  lease?(): { signal: AbortSignal; dispose(): void };
  allowsNetwork?(): boolean;
}

export type ToolPreExecutionCheckResult =
  | { readonly kind: "allow"; readonly notice?: string }
  | { readonly kind: "deny"; readonly reason: string }
  | { readonly kind: "suspend_for_approval"; readonly reason: string }
  | { readonly kind: "user_question"; readonly questions: readonly AgentUserQuestionItem[] };

export interface KernelDispatchedTool {
  definition: AgentToolDefinition;
  live(): boolean;
  lease?(): { signal: AbortSignal; dispose(): void };
  checkApproval?(call: AgentToolCall, step: number, preApproved?: boolean): ToolPreExecutionCheckResult | Promise<ToolPreExecutionCheckResult>;
  isConcurrencySafe?(): boolean;
  observeResult?(result: AgentToolResult): void;
  executionContext?(callId: string, callOrdinal: number): AgentToolExecutionContext;
  projectResult?(result: AgentToolResult, context: AgentToolExecutionContext): AgentToolResult;
}

export interface KernelStepCompilation {
  request: PreparedAgentRequest;
  bound: ReadonlyMap<string, KernelDispatchedTool>;
  canSend(): boolean;
  onModelRequest?(): void;
  onModelSettlement?(): readonly AgentPromptInput[];
  compactedRounds?: readonly AgentRound[];
  compactedRoundCount?: number;
  history?: readonly AgentReplayTurn[];
  summary?: string;
  pruned?: { count: number; removedCodePoints: number };
  activeTaint?: TaintLevel;
  historyCompaction?: AgentHistoryCompaction;
}

export interface KernelStepCompiler {
  selectModel(direct: AgentModelAdapter | undefined): KernelSelectedModel;
  invokeLoopGuard?(
    guard: ReturnType<typeof createLoopHygieneGuard>,
    context: Parameters<NonNullable<AgentExecutionGuard["beforeToolCall"]>>[0]
  ): AgentExecutionGuardDecision | Promise<AgentExecutionGuardDecision> | undefined;
  compile(options: {
    stepId: string;
    runId: string;
    step: number;
    signal: AbortSignal;
    inputs: readonly AgentPromptInput[];
    rounds: readonly AgentRound[];
    settledRounds: readonly AgentRound[];
    history: readonly AgentReplayTurn[];
    historyCanSend?: () => boolean;
    summary?: string;
    activeTurnTaint?: TaintLevel;
    trigger: "pressure" | "context_overflow";
    contextBudgetChars?: number;
    profile?: AgentOutputProfile;
    modelId?: string;
    projections?: AgentStepManifest["projections"];
    model: KernelSelectedModel;
    disableTools?: boolean;
    resumingToolCalls?: boolean;
    priorContextProvenance?: AgentContextProvenanceStamp;
  }): Promise<KernelStepCompilation>;
}

export interface StepJournalEntry {
  readonly runId: string;
  readonly step: number;
  readonly canonicalRound: AgentRound;
  readonly projectedRound: AgentRound;
  readonly manifest: AgentStepManifest;
}

/** Write-Ahead Step Execution Journal Port for deterministic mid-turn crash recovery. */
export interface StepJournalPort {
  appendStep(entry: StepJournalEntry): void;
  loadSteps(runId: string): readonly StepJournalEntry[];
  saveSuspendedCheckpoint?(checkpoint: SuspendedTurnCheckpoint): void;
  loadSuspendedCheckpoint?(checkpointId: string): SuspendedTurnCheckpoint | undefined;
  deleteSuspendedCheckpoint?(checkpointId: string): void;
  claimSuspendedCheckpoint?(checkpointId: string, decision: ApprovalResumeDecision): boolean;
  releaseSuspendedCheckpoint?(checkpointId: string): void;
  saveSuspendedResult?(checkpointId: string, result: AgentRunResult): void;
  loadSuspendedResult?(checkpointId: string): AgentRunResult | undefined;
}

export interface KernelAgentOptions {
  maxRunTokens?: number;
  usageLedger?: AgentUsageLedger;
  inputs: readonly AgentPromptInput[];
  history?: readonly AgentReplayTurn[];
  historyCanSend?: () => boolean;
  projections?: AgentStepManifest["projections"];
  signal: AbortSignal;
  model?: AgentModelAdapter["model"];
  adapter?: AgentModelAdapter;
  modelId?: string;
  profile?: AgentOutputProfile;
  driver?: AgentDriver;
  tools?: readonly AgentToolAdvertisement[];
  executeTool?: (call: AgentToolCall, signal: AbortSignal, meta?: { step: number; callOrdinal: number }) => Promise<AgentToolResult>;
  audience?: AudienceScope;
  contextBudgetChars?: number;
  runId?: string;
  maxParallelTools?: number;
  stepJournal?: StepJournalPort;
  resumeFromJournal?: boolean;
  retainSuspendedCheckpoint?: boolean;
  onStep?: (manifest: AgentStepManifest) => void;
  onLifecycleEvent?: (event: AgentStreamLifecycleEvent) => void;
  wrapFetch?: (request: PreparedAgentRequest, provider: string, send?: typeof fetch) => typeof fetch;
  onDelta?: (text: string) => void;
  onReasoningDelta?: (text: string) => void;
  goalRequiresVerification?: boolean;
  verifyGoal?: (rounds: readonly AgentRound[], signal: AbortSignal) => boolean | Promise<boolean>;
  maxSteps?: number;
  maxRetries?: number;
  retryDelayMs?: number;
  loopHygiene?: LoopHygieneGuardConfig | false;
  stepCompiler?: KernelStepCompiler;
}

export interface AgentRunResult extends AgentTurnReport {
  steps: AgentStepManifest[];
  output?: unknown;
  suspendedCheckpoint?: SuspendedTurnCheckpoint;
  /** Settled model projections, kept apart from canonical tool receipts and the compacted window. */
  replayRounds?: readonly AgentRound[];
  replayTaint?: TaintLevel;
  historyCompaction?: AgentHistoryCompaction;
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}

function isTransient(error: unknown) {
  if (typeof error !== "object" || error === null || !("status" in error || "statusCode" in error)) return false;
  const status = "status" in error ? error.status : error.statusCode;
  return status === 408 || status === 429 || (typeof status === "number" && status >= 500 && status < 600);
}

class RepairableContextOverflow extends Error {
  constructor(readonly error: unknown) {
    super("Model context limit reached before any response was emitted", { cause: error });
  }
}

function isContextOverflow(error: unknown) {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  if (error.code === "MODEL_CONTEXT_LIMIT") return true;
  const status = "status" in error ? error.status : ("statusCode" in error ? error.statusCode : undefined);
  return (status === 400 || status === 413) && error.code === "context_length_exceeded";
}

async function readRound(
  options: KernelAgentOptions,
  runId: string,
  step: number,
  model: KernelSelectedModel,
  request: PreparedAgentRequest,
  retry: { remaining: number; irreversible: boolean },
  canSend: () => boolean,
  signal: AbortSignal,
  onModelRequest?: () => void
) {
  const requireModel = () => {
    signal.throwIfAborted();
    if (!model.live()) throw new Error("Selected model adapter is no longer available");
  };
  const requireRequest = () => {
    requireModel();
    if (!canSend()) throw new Error("Assembled request grants expired before sending");
  };
  for (;;) {
    let iterator: AsyncIterator<ModelEvent> | undefined;
    let ended = false;
    let text = "";
    const calls: AgentToolCall[] = [];
    let emitted = false;
    try {
      requireRequest();
      const { resolveMedia, wrapFetch, ...data } = request;
      const prepared: PreparedAgentRequest = { ...structuredClone({ ...data, signal: undefined }), signal, resolveMedia, wrapFetch };
      prepared.transportTraced = Boolean(options.wrapFetch);
      prepared.wrapFetch = (provider, send) => {
        const transport = options.wrapFetch?.(request, provider, send) ?? send ?? globalThis.fetch;
        return (input, init) => {
          requireRequest();
          if (model.allowsNetwork && !model.allowsNetwork()) throw new Error("Model adapter network access denied");
          const upstream = init?.signal ?? (input instanceof Request ? input.signal : undefined);
          return transport(input, { ...init, signal: upstream ? AbortSignal.any([signal, upstream]) : signal });
        };
      };
      iterator = model.adapter.model(prepared)[Symbol.asyncIterator]();
      const stream = iterator;
      let accepted = false;
      for (;;) {
        if (!accepted) requireRequest();
        const event = await abortable(() => stream.next(), signal);
        requireModel();
        if (!accepted && (event.done || (event.value.kind !== "error" && event.value.kind !== "cancelled"))) {
          accepted = true;
          onModelRequest?.();
        }
        if (event.done) {
          ended = true;
          return { text, calls };
        }
        const value = event.value;
        switch (value.kind) {
          case "finish":
            return { text, calls, usage: value.usage };
          case "cancelled":
            throw new DOMException(value.reason ?? "Model cancelled", "AbortError");
          case "error":
            throw Object.assign(new Error(value.message), { status: value.status, code: value.code });
          case "tool": {
            const call = AgentToolCallSchema.parse(value);
            emitted = true;
            if (calls.some((other) => other.id === call.id)) throw new Error("Duplicate model tool call ID");
            calls.push(call);
            break;
          }
          case "reasoning_delta":
            emitted = true;
            retry.irreversible = true;
            options.onReasoningDelta?.(value.text);
            options.onLifecycleEvent?.({ kind: "reasoning_delta", runId, step, text: value.text });
            break;
          case "delta":
            emitted = true;
            text += value.text;
            retry.irreversible = true;
            options.onDelta?.(value.text);
            options.onLifecycleEvent?.({ kind: "text_delta", runId, step, text: value.text });
            break;
          default:
            throw new TypeError("Unknown model stream event");
        }
      }
    } catch (error) {
      signal.throwIfAborted();
      if (!emitted && isContextOverflow(error)) throw new RepairableContextOverflow(error);
      if (retry.irreversible || retry.remaining === 0 || !isTransient(error)) throw error;
      retry.remaining--;
    } finally {
      if (!ended && iterator?.return) {
        const close = iterator.return.bind(iterator);
        void Promise.resolve().then(close).catch(() => undefined);
      }
    }
    await wait(options.retryDelayMs ?? 10, signal);
  }
}

function sameReceipt(result: AgentToolResult) {
  return { canonical: result, projected: result };
}
function failure(error: unknown) {
  return sameReceipt({ status: "failed", error: error instanceof Error ? error.message : String(error) });
}
export async function invokeBoundTool(
  call: AgentToolCall,
  definition: AgentToolDefinition,
  live: () => boolean,
  combined: AbortSignal,
  signal: AbortSignal,
  audience: AudienceScope = "only_owner",
  tool?: KernelDispatchedTool,
  callOrdinal = 0
) {
  if (!live() || call.name !== definition.name) return failure("Tool permission or generation expired");
  let started = false;
  const context = tool?.executionContext?.(call.id, callOrdinal) ?? { audience, callId: call.id, callOrdinal };
  const unknownOutcome = () => sameReceipt(definition.capabilityRisk === "read_only_safe"
    ? { status: "unverified", value: { execution: "unknown" } } : pendingToolReconciliation());
  const timeoutMs = definition.timeoutMs;
  if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647)) {
    return failure("Invalid tool timeoutMs");
  }
  const deadline = timeoutMs === undefined ? undefined : new AbortController();
  const executionSignal = deadline ? AbortSignal.any([combined, deadline.signal]) : combined;
  const timer = timeoutMs === undefined ? undefined : setTimeout(() => deadline!.abort(new DOMException("Tool deadline exceeded", "TimeoutError")), timeoutMs);
  const toolTimedOut = () => deadline?.signal.aborted && executionSignal.reason === deadline.signal.reason;
  const timeoutResult = () => {
    const error = `Tool ${call.name} timed out after ${timeoutMs}ms`;
    return definition.capabilityRisk === "read_only_safe"
      ? sameReceipt({ status: "failed", error: `TOOL_TIMEOUT: ${error}`, errorCode: "TOOL_TIMEOUT" })
      : sameReceipt(pendingToolReconciliation("TOOL_TIMEOUT", error));
  };
  try {
    const input = definition.inputSchema.parse(structuredClone(call.input));
    const raw = await abortable(() => {
      if (!live()) throw new Error("Tool permission or generation expired");
      started = true;
      return definition.execute({ ...call, input }, executionSignal, context);
    }, definition.capabilityRisk === "read_only_safe" ? executionSignal : combined);
    signal.throwIfAborted();
    if (toolTimedOut()) return timeoutResult();
    if (!live()) return unknownOutcome();
    const result = AgentToolResultSchema.parse(raw);
    if (result.status === "failed" || requiresToolReconciliation(result)) return sameReceipt(result);
    const value = structuredClone(definition.resultSchema.parse(result.value));
    if (!live()) return unknownOutcome();
    const notice = result.status === "unverified" && definition.capabilityRisk !== "read_only_safe"
      ? "The external action has an unconfirmed outcome. Reconcile its effects before retrying." : result.executionNotice;
    const canonical: AgentToolResult = { ...result, value, ...(notice ? { executionNotice: notice } : {}) };
    try {
      const material = definition.project(structuredClone(value), context);
      if (!live()) throw new Error("Tool no longer visible");
      const projected: AgentToolResult = { ...canonical, value: JSON.parse(JSON.stringify(material)) };
      return { canonical, projected: tool?.projectResult?.(projected, context) ?? projected };
    } catch {
      return {
        canonical,
        projected: { status: "unverified" as const, value: { execution: "returned", projection: "unavailable" } }
      };
    }
  } catch (error) {
    signal.throwIfAborted();
    if (toolTimedOut()) return timeoutResult();
    return started ? unknownOutcome() : failure(error);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function dispatchTool(
  call: AgentToolCall,
  bound: KernelDispatchedTool | undefined,
  options: KernelAgentOptions,
  hasHostCompiler: boolean,
  step: number,
  callOrdinal: number,
  toolOrdinal: number
) {
  const { signal } = options;
  if (!hasHostCompiler) {
    if (!options.executeTool) return failure("Tool unavailable");
    try {
      return sameReceipt(
        AgentToolResultSchema.parse(
          await abortable(() => options.executeTool!(call, signal, { step, callOrdinal }), signal)
        )
      );
    } catch (error) {
      signal.throwIfAborted();
      return failure(error);
    }
  }
  if (!bound) return failure("Tool was not advertised for this step");
  const lease = bound.lease?.();
  try {
    return await invokeBoundTool(
      call,
      bound.definition,
      bound.live,
      lease ? AbortSignal.any([signal, lease.signal]) : signal,
      signal,
      options.audience,
      bound,
      toolOrdinal
    );
  } finally {
    lease?.dispose();
  }
}

function isCallConcurrencySafe(bound: KernelDispatchedTool | undefined): boolean {
  return Boolean(bound && bound.definition.capabilityRisk === "read_only_safe" &&
    (bound.isConcurrencySafe?.() ?? bound.definition.concurrencySafe ?? true));
}

async function executeBoundedParallel<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const limit = Math.max(1, concurrency);
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await worker(items[idx]!);
    }
  });
  await Promise.all(runners);
  return results;
}

export interface ApprovedActionTurn {
  /** A workflow supplies an already authorized call and captures the binding before dispatch. */
  action: { call: AgentToolCall; definition: AgentToolDefinition; live(): boolean };
  audience?: AudienceScope;
  signal: AbortSignal;
  verifyGoal?: (rounds: readonly AgentRound[], signal: AbortSignal) => boolean | Promise<boolean>;
}

interface InternalLoopResumeState {
  readonly usageEntries?: readonly AgentUsageEntry[];
  readonly runId: string;
  readonly startStep: number;
  readonly initialRounds: readonly AgentRound[];
  readonly initialProjectedRounds: readonly AgentRound[];
  readonly initialTaint?: TaintLevel;
  readonly pendingStepResume?: {
    readonly partialStepText: string;
    readonly completedReceipts: readonly SuspendedStepReceiptEntry[];
    readonly remainingCalls: readonly AgentToolCall[];
    readonly preApprovedCallId?: string;
    readonly rejectedCall?: { readonly call: AgentToolCall; readonly reason: string };
    readonly answeredCall?: SuspendedStepReceiptEntry;
  };
}

async function executeAgentLoop(
  options: KernelAgentOptions,
  resumeState?: InternalLoopResumeState
): Promise<AgentRunResult> {
  const {
    signal,
    maxSteps = 30,
    maxRetries = 3,
    maxParallelTools = 6,
    driver = toolLoopDriver,
    stepCompiler
  } = options;
  signal.throwIfAborted();
  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1 || !Number.isSafeInteger(maxRetries) || maxRetries < 0) {
    throw new RangeError("Invalid execution limits");
  }
  if (options.model && options.adapter) throw new Error("Select one model adapter per run");
  const direct =
    options.adapter ??
    (options.model && { model: options.model, capabilities: { tools: true, structuredOutput: true } });
  const model: KernelSelectedModel = stepCompiler
    ? stepCompiler.selectModel(direct)
    : (() => {
        if (!direct) throw new Error("Select an agent model adapter");
        if (options.profile?.schema && !direct.capabilities?.structuredOutput) {
          throw new Error("Adapter does not support structured output");
        }
        return { adapter: direct, identity: { id: "direct" }, live: () => true };
      })();

  const inputs = structuredClone([...options.inputs]);
  const runId = resumeState?.runId ?? options.runId ?? randomUUID();
  const rounds: AgentRound[] = resumeState ? structuredClone([...resumeState.initialRounds]) : [];
  const projectedRounds: AgentRound[] = resumeState ? structuredClone([...resumeState.initialProjectedRounds]) : [];
  const replayRounds = [...projectedRounds];
  let history = structuredClone(options.history ?? []);
  let summary: string | undefined;
  let activeTurnTaint = resumeState?.initialTaint;
  let historyCompaction: AgentHistoryCompaction | undefined;
  const steps: AgentStepManifest[] = [];
  const ledger = options.usageLedger ?? new RunTokenLedger(options.maxRunTokens);
  for (const entry of resumeState?.usageEntries ?? []) ledger.record(entry);
  function usageReport() {
    const usage = ledger.total();
    const unmeteredSteps = ledger.unmetered();
    const entries = ledger.entries();
    const usageCoverage = { requests: entries.length, metered: entries.length - unmeteredSteps,
      cacheReported: entries.filter(entry => entry.usage?.cachedInputTokens !== undefined).length,
      reasoningReported: entries.filter(entry => entry.usage?.reasoningTokens !== undefined).length };
    return { ...(usage && { usage }), ...(unmeteredSteps && { unmeteredSteps }), ...(entries.length && { usageCoverage }) };
  }
  const budgetStop = (): AgentRunResult => {
    options.onLifecycleEvent?.({ kind: "turn_finish", runId, stopReason: "budget_exceeded" });
    return { rounds, replayRounds, replayTaint: activeTurnTaint, historyCompaction, steps,
      ...usageReport(), stopReason: "budget_exceeded", goalVerification: "unverified" };
  };
  let startStep = resumeState?.startStep ?? 0;

  if (!resumeState && options.resumeFromJournal && options.stepJournal) {
    const journaled = options.stepJournal.loadSteps(runId);
    for (const entry of journaled) {
      rounds.push(structuredClone(entry.canonicalRound));
      projectedRounds.push(structuredClone(entry.projectedRound));
      replayRounds.push(structuredClone(entry.projectedRound));
      steps.push(structuredClone(entry.manifest));
      ledger.record({ stepId: entry.manifest.stepId, usage: entry.manifest.usage });
      for (const child of entry.manifest.descendantUsage ?? []) ledger.record(child);
      startStep = Math.max(startStep, entry.step + 1);
    }
  }

  const journaledUsage = new Set(ledger.entries().map(entry => entry.stepId));
  const retry = { remaining: maxRetries, irreversible: rounds.length > 0 };
  const loopGuard = options.loopHygiene === false ? undefined : createLoopHygieneGuard(options.loopHygiene, rounds, runId);
  let disableToolsForFinalConvergence = false;
  let pendingStepResume = resumeState?.pendingStepResume;

  options.onLifecycleEvent?.({ kind: "turn_start", runId });

  for (let step = startStep; step < maxSteps; step++) {
    if (ledger.exhausted() && !pendingStepResume) return budgetStop();
    const compile = (trigger: "pressure" | "context_overflow"): Promise<KernelStepCompilation> => abortable(async () => {
      if (stepCompiler) {
        return stepCompiler.compile({
          stepId: `${runId}/${step}`,
          runId,
          step,
          inputs,
          signal,
          model,
          modelId: options.modelId,
          profile: options.profile,
          rounds: projectedRounds,
          settledRounds: rounds,
          history,
          historyCanSend: options.historyCanSend,
          summary,
          activeTurnTaint,
          trigger,
          projections: options.projections,
          contextBudgetChars: options.contextBudgetChars,
          disableTools: disableToolsForFinalConvergence,
          resumingToolCalls: pendingStepResume !== undefined,
          priorContextProvenance: steps.at(-1)?.contextProvenance
        });
      }
      const request = assembleKernelStep({
        stepId: `${runId}/${step}`,
        step,
        inputs,
        signal,
        rounds: projectedRounds,
        history,
        tools: disableToolsForFinalConvergence ? [] : options.tools,
        audience: options.audience,
        contextBudgetChars: options.contextBudgetChars,
        profile: options.profile,
        modelIdentity: { ...model.identity, ...(options.modelId ? { requestedId: options.modelId } : {}) },
        projections: options.projections
      });
      return { request, bound: new Map(), canSend: () => options.historyCanSend?.() !== false };
    }, signal);

    let compiled = await compile("pressure");
    const publishCompilation = (value: KernelStepCompilation, recordStep: boolean) => {
      if (value.compactedRounds) projectedRounds.splice(0, projectedRounds.length, ...structuredClone(value.compactedRounds));
      if (value.history) history = structuredClone(value.history);
      if (value.summary !== undefined) summary = value.summary;
      if (value.activeTaint) activeTurnTaint = value.activeTaint;
      if (value.historyCompaction) {
        historyCompaction = {
          summary: Array.from([historyCompaction?.summary, value.historyCompaction.summary].filter(Boolean).join("\n"))
            .slice(-2048).join(""),
          coveredSourceEventIds: [...new Set([
            ...(historyCompaction?.coveredSourceEventIds ?? []), ...value.historyCompaction.coveredSourceEventIds
          ])]
        };
      }
      if (value.compactedRoundCount) options.onLifecycleEvent?.({
        kind: "context_compacted", runId, step, compactedRoundCount: value.compactedRoundCount
      });
      if (value.pruned?.count) options.onLifecycleEvent?.({ kind: "tool_results_pruned", runId, step, ...value.pruned });
      if (recordStep) steps.push(value.request.manifest);
      else steps[steps.length - 1] = value.request.manifest;
      options.onStep?.(structuredClone(value.request.manifest));
      if (recordStep) options.onLifecycleEvent?.({ kind: "step_start", runId, step, manifest: structuredClone(value.request.manifest) });
    };
    publishCompilation(compiled, true);

    let text: string;
    let calls: AgentToolCall[];
    const completedReceipts: SuspendedStepReceiptEntry[] = [];

    if (pendingStepResume) {
      const recorded = resumeState?.usageEntries?.find(entry => entry.stepId === compiled.request.manifest.stepId);
      if (recorded?.usage) compiled.request.manifest.usage = recorded.usage;
      text = pendingStepResume.partialStepText;
      for (const done of pendingStepResume.completedReceipts) {
        completedReceipts.push(structuredClone(done));
      }
      if (pendingStepResume.rejectedCall) {
        const rej = sameReceipt({
          status: "failed",
          error: `APPROVAL_REJECTED:${pendingStepResume.rejectedCall.reason}`
        });
        completedReceipts.push({
          call: structuredClone(pendingStepResume.rejectedCall.call),
          canonical: rej.canonical,
          projected: rej.projected
        });
      }
      if (pendingStepResume.answeredCall) completedReceipts.push(structuredClone(pendingStepResume.answeredCall));
      calls = structuredClone([...pendingStepResume.remainingCalls]);
      retry.irreversible = true;
    } else {
      const read = (value: KernelStepCompilation) => {
        const lease = model.lease?.();
        const stepSignal = lease ? AbortSignal.any([signal, lease.signal]) : signal;
        return readRound(options, runId, step, model, value.request, retry, value.canSend, stepSignal, value.onModelRequest)
          .finally(() => lease?.dispose());
      };
      const roundOut = await read(compiled).catch(async (error: unknown) => {
        if (!(error instanceof RepairableContextOverflow)) throw error;
        signal.throwIfAborted();
        if (!stepCompiler) throw error.error;
        const repaired = await compile("context_overflow");
        const budget = (request: PreparedAgentRequest): NonNullable<AgentStepManifest["inputBudget"]> =>
          request.manifest.inputBudget ?? {size:Buffer.byteLength(JSON.stringify([request.messages,request.tools,request.output])), unit:"bytes"};
        const before = budget(compiled.request);
        const after = budget(repaired.request);
        if (before.unit !== after.unit || after.size >= before.size) throw error.error;
        const recovery = { reason: "context_overflow" as const, previousFingerprint: compiled.request.manifest.fingerprint, before, after };
        repaired.request.manifest.requestRecovery = recovery;
        options.onLifecycleEvent?.({
          kind: "model_request_recompiled", runId, step, ...recovery, fingerprint: repaired.request.manifest.fingerprint
        });
        compiled = repaired;
        publishCompilation(compiled, false);
        return read(compiled).catch((retryError: unknown) => {
          throw retryError instanceof RepairableContextOverflow ? retryError.error : retryError;
        });
      });
      ledger.record({ stepId: compiled.request.manifest.stepId, usage: roundOut.usage });
      if (roundOut.usage) compiled.request.manifest.usage = roundOut.usage;
      text = roundOut.text;
      calls = roundOut.calls;
      const retained = compiled.onModelSettlement?.() ?? [];
      if (retained.some(fragment => fragment.role === "user")) loopGuard?.reset(runId);
      inputs.push(...structuredClone(retained));
    }
    const { request, bound } = compiled;

    const preApprovedCallId = pendingStepResume?.preApprovedCallId;
    pendingStepResume = undefined;

    const allStepCalls = [...completedReceipts.map((r) => r.call), ...calls];
    const toolOrdinals = new Map<string, number>();
    const callsByTool = new Map<string, number>();
    for (const call of allStepCalls) {
      const ordinal = callsByTool.get(call.name) ?? 0;
      toolOrdinals.set(call.id, ordinal);
      callsByTool.set(call.name, ordinal + 1);
    }
    const decision =
      allStepCalls.length > 0 && completedReceipts.length > 0 && calls.length === 0
        ? "execute_tools"
        : driver({ step, text, calls: structuredClone(allStepCalls), rounds: structuredClone(rounds), signal });
    signal.throwIfAborted();
    if (decision === "execute_tools" && !allStepCalls.length) {
      throw new Error("Driver requested tools without a model tool call");
    }

    for (const { call, canonical } of completedReceipts) {
      loopGuard?.beforeToolCall({ runId, step, call });
      bound.get(call.name)?.observeResult?.(canonical);
    }
    const precheck = async (call: AgentToolCall, tool: KernelDispatchedTool | undefined): Promise<ToolPreExecutionCheckResult> => {
      if (!tool) return { kind: "allow" };
      if (!tool.live()) return { kind: "deny", reason: "Tool permission or generation expired" };
      if (tool.checkApproval) return abortable(() => Promise.resolve(tool.checkApproval!(call, step, call.id === preApprovedCallId)), signal);
      return tool.definition.requiresApproval && call.id !== preApprovedCallId
        ? { kind: "suspend_for_approval", reason: `Tool ${call.name} requires explicit approval` }
        : { kind: "allow" };
    };
    const runTool = async (call: AgentToolCall, tool: KernelDispatchedTool | undefined, ordinal: number, priorNotice?: string) => {
      const decisionContext = { runId, step, call, priorRounds: rounds, audience: options.audience ?? "only_owner" as const,
        activeTurnTaint: tool?.executionContext?.(call.id, toolOrdinals.get(call.id)!)?.activeTurnTaint ?? activeTurnTaint ?? "trusted_owner" };
      const hygiene = loopGuard && (stepCompiler?.invokeLoopGuard
        ? await stepCompiler.invokeLoopGuard(loopGuard, decisionContext) : loopGuard.beforeToolCall(decisionContext));
      const receipt = hygiene?.action === "block"
        ? sameReceipt({ status: "failed", error: `EXECUTION_GUARD_BLOCKED: ${hygiene.reason}` })
        : await dispatchTool(call, tool, options, Boolean(stepCompiler), step, ordinal, toolOrdinals.get(call.id)!);
      const notice = [receipt.projected.executionNotice, priorNotice, hygiene?.action === "allow" ? hygiene.notice : undefined].filter(Boolean).join("\n");
      return notice
        ? { ...receipt, projected: { ...receipt.projected, executionNotice: notice } }
        : receipt;
    };

    // Execute remaining calls in batches: parallel for consecutive read_only_safe/concurrencySafe, barrier for writes & HITL checks.
    let callIdx = 0;
    while (callIdx < calls.length) {
      retry.irreversible = true;
      const currentCall = calls[callIdx]!;
      const currentOrdinal = completedReceipts.length;

      if (ledger.exhausted()) {
        completedReceipts.push({ call: currentCall, ...failure("Run token budget exhausted before dispatch") });
        callIdx += 1;
        continue;
      }
      if (decision !== "execute_tools") {
        const declined = failure("Tool call declined by run driver");
        completedReceipts.push({
          call: currentCall,
          canonical: declined.canonical,
          projected: declined.projected
        });
        callIdx += 1;
        continue;
      }

      const boundTool = bound.get(currentCall.name);
      const approvalDecision = await precheck(currentCall, boundTool);
      if (approvalDecision.kind === "deny") {
        const receipt = failure(approvalDecision.reason);
        completedReceipts.push({ call: currentCall, ...receipt });
        callIdx += 1;
        continue;
      }
      if (approvalDecision.kind === "suspend_for_approval" || approvalDecision.kind === "user_question") {
          const checkpoint: SuspendedTurnCheckpoint = {
            usageEntries: ledger.entries(),
            maxRunTokens: ledger.maxRunTokens,
            checkpointId: `chk_${randomUUID()}`,
            runId,
            step,
            partialStepText: text,
            inputs: structuredClone(inputs),
            rounds: structuredClone(rounds),
            projectedRounds: structuredClone(replayRounds),
            activeTaint: activeTurnTaint,
            completedReceiptsInStep: structuredClone(completedReceipts),
            blockedCall: structuredClone(currentCall),
            remainingCallsInStep: structuredClone(calls.slice(callIdx + 1)),
            ...(approvalDecision.kind === "user_question"
              ? { suspensionKind: "user_question" as const, questions: approvalDecision.questions, reason: "Waiting for user answers" }
              : { reason: approvalDecision.reason })
          };
          options.stepJournal?.saveSuspendedCheckpoint?.(checkpoint);
          options.onLifecycleEvent?.({ kind: "hitl_suspended", runId, step, checkpoint });
          options.onLifecycleEvent?.({ kind: "turn_finish", runId, stopReason: "suspended_for_approval" });
          return {
            rounds,
            steps,
            stopReason: "suspended_for_approval",
            goalVerification: "unverified",
            ...usageReport(),
            suspendedCheckpoint: checkpoint
          };
      }

      // Gather contiguous concurrency-safe batch if none require approval
      if (isCallConcurrencySafe(boundTool)) {
        const batch: Array<{ call: AgentToolCall; bound: KernelDispatchedTool | undefined; ordinal: number; notice?: string }> = [];
        let scan = callIdx;
        while (scan < calls.length) {
          const cand = calls[scan]!;
          const candBound = bound.get(cand.name);
          if (!isCallConcurrencySafe(candBound)) break;
          const candidateDecision = scan === callIdx ? approvalDecision : await precheck(cand, candBound);
          if (candidateDecision.kind !== "allow") break;
          batch.push({ call: cand, bound: candBound, ordinal: currentOrdinal + (scan - callIdx), notice: candidateDecision.notice });
          scan += 1;
        }

        if (batch.length > 0) {
          for (const item of batch) {
            options.onLifecycleEvent?.({
              kind: "tool_execution_start",
              runId,
              step,
              call: item.call,
              parallelBatchSize: batch.length
            });
          }
          const batchReceipts = await executeBoundedParallel(batch, maxParallelTools, async (item) => {
            const receipt = await runTool(item.call, item.bound, item.ordinal, item.notice);
            options.onLifecycleEvent?.({
              kind: "tool_execution_end",
              runId,
              step,
              call: item.call,
              status: receipt.canonical.status
            });
            return { call: item.call, ...receipt };
          });
          signal.throwIfAborted();
          for (const done of batchReceipts) {
            completedReceipts.push(done);
            bound.get(done.call.name)?.observeResult?.(done.canonical);
          }
          callIdx = scan;
          continue;
        }
      }

      // Serial mutating/barrier call
      options.onLifecycleEvent?.({
        kind: "tool_execution_start",
        runId,
        step,
        call: currentCall,
        parallelBatchSize: 1
      });
      const receipt = await runTool(currentCall, boundTool, currentOrdinal, approvalDecision.notice);
      signal.throwIfAborted();
      options.onLifecycleEvent?.({
        kind: "tool_execution_end",
        runId,
        step,
        call: currentCall,
        status: receipt.canonical.status
      });
      completedReceipts.push({
        call: currentCall,
        canonical: receipt.canonical,
        projected: receipt.projected
      });
      boundTool?.observeResult?.(receipt.canonical);
      callIdx += 1;
    }

    const canonical: AgentRound = {
      text,
      receipts: completedReceipts.map((r) => ({ call: r.call, result: r.canonical }))
    };
    const projected: AgentRound = {
      text,
      receipts: completedReceipts.map((r) => ({ call: r.call, result: r.projected }))
    };
    rounds.push(canonical);
    projectedRounds.push(projected);
    replayRounds.push(projected);
    const newlyMeasured = ledger.entries().filter(entry => !journaledUsage.has(entry.stepId));
    const children = newlyMeasured.filter(entry => entry.stepId !== request.manifest.stepId);
    if (children.length) request.manifest.descendantUsage = children;
    for (const entry of newlyMeasured) journaledUsage.add(entry.stepId);
    options.stepJournal?.appendStep({
      runId,
      step,
      canonicalRound: structuredClone(canonical),
      projectedRound: structuredClone(projected),
      manifest: structuredClone(request.manifest)
    });

    if (ledger.exhausted()) return budgetStop();
    if (decision === "finish") {
      if (options.profile) {
        try {
          const output = options.profile.parse(text);
          const goalVerification = options.verifyGoal
            ? (await abortable(() => options.verifyGoal!(structuredClone(rounds), signal), signal))
              ? "verified"
              : "unverified"
            : options.goalRequiresVerification
              ? "unverified"
              : "not_applicable";
          options.onLifecycleEvent?.({ kind: "turn_finish", runId, stopReason: "finished" });
          return { rounds, replayRounds, replayTaint: activeTurnTaint, historyCompaction, steps, ...usageReport(), stopReason: "finished", goalVerification, output };
        } catch (parseError) {
          if (
            options.profile.schema &&
            request.tools.length > 0 &&
            !disableToolsForFinalConvergence &&
            step + 1 < maxSteps
          ) {
            disableToolsForFinalConvergence = true;
            continue;
          }
          throw parseError;
        }
      }
      const goalVerification = options.verifyGoal
        ? (await abortable(() => options.verifyGoal!(structuredClone(rounds), signal), signal))
          ? "verified"
          : "unverified"
        : options.goalRequiresVerification
          ? "unverified"
          : "not_applicable";
      options.onLifecycleEvent?.({ kind: "turn_finish", runId, stopReason: "finished" });
      return { rounds, replayRounds, replayTaint: activeTurnTaint, historyCompaction, steps, ...usageReport(), stopReason: "finished", goalVerification };
    }
  }
  options.onLifecycleEvent?.({ kind: "turn_finish", runId, stopReason: "step_limit" });
  return { rounds, replayRounds, replayTaint: activeTurnTaint, historyCompaction, steps, ...usageReport(), stopReason: "step_limit", goalVerification: "unverified" };
}

export async function runKernelAgentTurn(options: KernelAgentOptions | ApprovedActionTurn): Promise<AgentRunResult> {
  if ("action" in options) {
    options.signal.throwIfAborted();
    const { call: candidate, definition, live } = options.action;
    const call = AgentToolCallSchema.parse(candidate);
    const result = await invokeBoundTool(call, definition, live, options.signal, options.signal, options.audience);
    const rounds: AgentRound[] = [{ text: "", receipts: [{ call, result: result.canonical }] }];
    const verified =
      options.verifyGoal && (await abortable(() => options.verifyGoal!(structuredClone(rounds), options.signal), options.signal));
    return {
      rounds,
      steps: [],
      stopReason: "finished",
      goalVerification: verified ? "verified" : "unverified",
      output: result.projected
    };
  }
  return executeAgentLoop(options);
}

/**
 * Resumes a mid-turn `suspended_for_approval` checkpoint in-place (with optional modified tool arguments
 * or rejection feedback) without re-executing earlier steps or re-running the suspended step's LLM call.
 */
export async function resumeKernelAgentTurn(
  checkpoint: SuspendedTurnCheckpoint,
  decision: ApprovalResumeDecision,
  options: Omit<KernelAgentOptions, "inputs" | "runId">
): Promise<AgentRunResult> {
  if ((checkpoint.suspensionKind === "user_question") !== (decision.action === "answer_questions")) {
    throw new SuspendedTurnDecisionError("Decision does not match the suspended interaction");
  }
  let answerReceipt: SuspendedStepReceiptEntry | undefined;
  if (decision.action === "answer_questions" && checkpoint.suspensionKind === "user_question") {
    try {
      decision = { action: "answer_questions", answers: validateAgentUserQuestionAnswers(checkpoint.questions, decision.answers) };
      answerReceipt = { call: checkpoint.blockedCall, ...sameReceipt({ status: "verified", value: { answers: decision.answers } }) };
    } catch (error) {
      throw new SuspendedTurnDecisionError(error instanceof Error ? error.message : String(error));
    }
  }
  options.signal.throwIfAborted();
  if (options.stepJournal?.claimSuspendedCheckpoint && !options.stepJournal.claimSuspendedCheckpoint(checkpoint.checkpointId, decision)) {
    throw new SuspendedTurnDecisionError("Suspended interaction has already been claimed or answered");
  }
  try {
    const saved = options.stepJournal?.loadSuspendedResult?.(checkpoint.checkpointId);
    if (saved) return saved;
    const resumeState = buildSuspendedResumeState(checkpoint, decision, options.stepJournal, answerReceipt);
    const maxRunTokens = effectiveRunTokenBudget(options.maxRunTokens, checkpoint.maxRunTokens);
    const result = await executeAgentLoop({ ...options, maxRunTokens, runId: checkpoint.runId, inputs: checkpoint.inputs }, resumeState);
    if (!options.retainSuspendedCheckpoint) options.stepJournal?.deleteSuspendedCheckpoint?.(checkpoint.checkpointId);
    else options.stepJournal?.saveSuspendedResult?.(checkpoint.checkpointId, result);
    return result;
  } finally {
    options.stepJournal?.releaseSuspendedCheckpoint?.(checkpoint.checkpointId);
  }
}

function buildSuspendedResumeState(
  checkpoint: SuspendedTurnCheckpoint,
  decision: ApprovalResumeDecision,
  journal: StepJournalPort | undefined,
  answerReceipt?: SuspendedStepReceiptEntry
): InternalLoopResumeState {
  const modifiedCall: AgentToolCall =
    decision.action === "approve" && decision.modifiedInput !== undefined
      ? { ...structuredClone(checkpoint.blockedCall), input: structuredClone(decision.modifiedInput) }
      : structuredClone(checkpoint.blockedCall);

  const resumeState: InternalLoopResumeState = {
    runId: checkpoint.runId,
    startStep: checkpoint.step,
    initialRounds: checkpoint.rounds,
    initialProjectedRounds: checkpoint.projectedRounds,
    usageEntries: checkpoint.usageEntries,
    initialTaint: checkpoint.recoveryContext?.activeTaint ?? checkpoint.activeTaint,
    pendingStepResume:
      decision.action === "approve"
        ? {
            partialStepText: checkpoint.partialStepText,
            completedReceipts: checkpoint.completedReceiptsInStep,
            remainingCalls: [modifiedCall, ...checkpoint.remainingCallsInStep],
            preApprovedCallId: modifiedCall.id
          }
        : decision.action === "reject" ? {
            partialStepText: checkpoint.partialStepText,
            completedReceipts: checkpoint.completedReceiptsInStep,
            remainingCalls: checkpoint.remainingCallsInStep,
            rejectedCall: {
              call: checkpoint.blockedCall,
              reason: decision.reason ?? "Declined by owner"
            }
          } : {
            partialStepText: checkpoint.partialStepText,
            completedReceipts: checkpoint.completedReceiptsInStep,
            remainingCalls: checkpoint.remainingCallsInStep,
            answeredCall: answerReceipt
          }
  };
  const restored = [];
  for (const entry of journal?.loadSteps(checkpoint.runId) ?? []) {
    if (entry.step < checkpoint.step) continue;
    if (entry.step !== checkpoint.step + restored.length) break;
    restored.push(entry);
  }
  if (restored.length) {
    return {
      ...resumeState,
      startStep: checkpoint.step + restored.length,
      initialRounds: [...checkpoint.rounds, ...restored.map(entry => entry.canonicalRound)],
      initialProjectedRounds: [...checkpoint.projectedRounds, ...restored.map(entry => entry.projectedRound)],
      pendingStepResume: undefined
    };
  }

  return resumeState;
}

export class SuspendedTurnDecisionError extends Error {
  readonly code = "SUSPENDED_TURN_DECISION_CONFLICT";
}

/**
 * Saga compensation runner for rolling back already-settled external tool side effects in reverse causal order.
 */
export async function compensateSettledToolRounds(
  rounds: readonly AgentRound[],
  toolsByName: ReadonlyMap<string, AgentToolDefinition>,
  audience: AudienceScope,
  signal: AbortSignal
): Promise<readonly { callId: string; toolName: string; compensated: boolean; error?: string }[]> {
  const outcomes: Array<{ callId: string; toolName: string; compensated: boolean; error?: string }> = [];
  const flatReceipts = rounds.flatMap((r) => r.receipts).reverse();
  for (const rec of flatReceipts) {
    if (rec.result.status !== "verified") continue;
    const def = toolsByName.get(rec.call.name);
    if (!def?.compensate) continue;
    try {
      await def.compensate({ call: rec.call, value: rec.result.value, audience }, signal);
      outcomes.push({ callId: rec.call.id, toolName: rec.call.name, compensated: true });
    } catch (error) {
      outcomes.push({
        callId: rec.call.id,
        toolName: rec.call.name,
        compensated: false,
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }
  return outcomes;
}

export class KernelAgentRuntime {
  runTurn(options: KernelAgentOptions) {
    return runKernelAgentTurn(options);
  }
  resumeTurn(
    checkpoint: SuspendedTurnCheckpoint,
    decision: ApprovalResumeDecision,
    options: Omit<KernelAgentOptions, "inputs" | "runId">
  ) {
    return resumeKernelAgentTurn(checkpoint, decision, options);
  }
  startTurn(options: Omit<KernelAgentOptions, "signal"> & { signal?: AbortSignal }) {
    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    return { result: this.runTurn({ ...options, signal }), cancel: (reason?: unknown) => controller.abort(reason) };
  }
}
