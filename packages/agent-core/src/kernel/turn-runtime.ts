import { randomUUID } from "node:crypto";
import {
  AgentToolCallSchema,
  AgentToolResultSchema,
  type AgentContextProvenanceStamp,
  type AgentModelAdapter,
  type AgentModelEvent,
  type AgentOutputProfile,
  type AgentPromptInput,
  type AgentRound,
  type AgentStepManifest,
  type AgentStreamLifecycleEvent,
  type AgentToolAdvertisement,
  type AgentToolCall,
  type AgentToolDefinition,
  type AgentToolExecutionContext,
  type AgentToolResult,
  type AgentTurnReport,
  type ApprovalResumeDecision,
  type AudienceScope,
  type PreparedAgentRequest,
  type SuspendedStepReceiptEntry,
  type SuspendedTurnCheckpoint
} from "@ai0/protocol";
import { abortable } from "./abortable.js";
import { assembleKernelStep } from "./authority-lanes.js";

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
  | { readonly kind: "allow" }
  | { readonly kind: "suspend_for_approval"; readonly reason: string };

export interface KernelDispatchedTool {
  definition: AgentToolDefinition;
  live(): boolean;
  lease?(): { signal: AbortSignal; dispose(): void };
  checkApproval?(call: AgentToolCall, step: number): ToolPreExecutionCheckResult | Promise<ToolPreExecutionCheckResult>;
  isConcurrencySafe?(): boolean;
  executionContext?(callId: string): AgentToolExecutionContext;
  projectResult?(result: AgentToolResult, context: AgentToolExecutionContext): AgentToolResult;
}

export interface KernelStepCompilation {
  request: PreparedAgentRequest;
  bound: ReadonlyMap<string, KernelDispatchedTool>;
  canSend(): boolean;
  onModelRequest?(): void;
  compactedRounds?: readonly AgentRound[];
  compactedRoundCount?: number;
}

export interface KernelStepCompiler {
  selectModel(direct: AgentModelAdapter | undefined): KernelSelectedModel;
  compile(options: {
    stepId: string;
    runId: string;
    step: number;
    signal: AbortSignal;
    inputs: readonly AgentPromptInput[];
    rounds: readonly AgentRound[];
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
}

export interface KernelAgentOptions {
  inputs: readonly AgentPromptInput[];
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
  stepCompiler?: KernelStepCompiler;
}

export interface AgentRunResult extends AgentTurnReport {
  steps: AgentStepManifest[];
  output?: unknown;
  suspendedCheckpoint?: SuspendedTurnCheckpoint;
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
    try {
      requireRequest();
      const prepared: PreparedAgentRequest = { ...structuredClone({ ...request, signal: undefined }), signal };
      if (options.wrapFetch) {
        prepared.wrapFetch = (provider, send) => {
          const transport = options.wrapFetch!(request, provider, send);
          return (input, init) => {
            requireRequest();
            if (model.allowsNetwork && !model.allowsNetwork()) {
              throw new Error("Model adapter network access denied");
            }
            const upstream = init?.signal ?? (input instanceof Request ? input.signal : undefined);
            return transport(input, { ...init, signal: upstream ? AbortSignal.any([signal, upstream]) : signal });
          };
        };
      }
      iterator = model.adapter.model(prepared)[Symbol.asyncIterator]();
      const stream = iterator;
      let started = false;
      for (;;) {
        const event = await abortable(() => {
          if (!started) {
            requireRequest();
            onModelRequest?.();
          }
          started = true;
          return stream.next();
        }, signal);
        requireModel();
        if (event.done) {
          ended = true;
          return { text, calls };
        }
        const value = event.value;
        switch (value.kind) {
          case "finish":
            return { text, calls };
          case "cancelled":
            throw new DOMException(value.reason ?? "Model cancelled", "AbortError");
          case "error":
            throw Object.assign(new Error(value.message), { status: value.status });
          case "tool": {
            const call = AgentToolCallSchema.parse(value);
            if (calls.some((other) => other.id === call.id)) throw new Error("Duplicate model tool call ID");
            calls.push(call);
            break;
          }
          case "reasoning_delta":
            options.onReasoningDelta?.(value.text);
            options.onLifecycleEvent?.({ kind: "reasoning_delta", runId, step, text: value.text });
            break;
          case "delta":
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
const unknownOutcome = () => sameReceipt({ status: "unverified", value: { execution: "unknown" } });

export async function invokeBoundTool(
  call: AgentToolCall,
  definition: AgentToolDefinition,
  live: () => boolean,
  combined: AbortSignal,
  signal: AbortSignal,
  audience: AudienceScope = "only_owner",
  tool?: KernelDispatchedTool
) {
  if (!live() || call.name !== definition.name) return failure("Tool permission or generation expired");
  let started = false;
  const context = tool?.executionContext?.(call.id) ?? { audience, callId: call.id };
  try {
    const input = definition.inputSchema.parse(structuredClone(call.input));
    const raw = await abortable(() => {
      if (!live()) throw new Error("Tool permission or generation expired");
      started = true;
      return definition.execute({ ...call, input }, combined, context);
    }, combined);
    if (!live()) return unknownOutcome();
    const result = AgentToolResultSchema.parse(raw);
    if (result.status === "failed") return sameReceipt(result);
    const value = structuredClone(definition.resultSchema.parse(result.value));
    if (!live()) return unknownOutcome();
    const canonical: AgentToolResult = { ...result, value };
    try {
      const material = definition.project(structuredClone(value), context);
      if (!live()) throw new Error("Tool no longer visible");
      const projected: AgentToolResult = { ...result, value: JSON.parse(JSON.stringify(material)) };
      return { canonical, projected: tool?.projectResult?.(projected, context) ?? projected };
    } catch {
      return {
        canonical,
        projected: { status: "unverified" as const, value: { execution: "returned", projection: "unavailable" } }
      };
    }
  } catch (error) {
    signal.throwIfAborted();
    return started ? unknownOutcome() : failure(error);
  }
}

async function dispatchTool(
  call: AgentToolCall,
  bound: KernelDispatchedTool | undefined,
  options: KernelAgentOptions,
  hasHostCompiler: boolean,
  step: number,
  callOrdinal: number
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
      bound
    );
  } finally {
    lease?.dispose();
  }
}

function isCallConcurrencySafe(bound: KernelDispatchedTool | undefined): boolean {
  if (!bound) return false;
  if (bound.isConcurrencySafe) return bound.isConcurrencySafe();
  if (bound.definition.concurrencySafe !== undefined) return bound.definition.concurrencySafe;
  return bound.definition.capabilityRisk === "read_only_safe";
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
  readonly runId: string;
  readonly startStep: number;
  readonly initialRounds: readonly AgentRound[];
  readonly initialProjectedRounds: readonly AgentRound[];
  readonly pendingStepResume?: {
    readonly partialStepText: string;
    readonly completedReceipts: readonly SuspendedStepReceiptEntry[];
    readonly remainingCalls: readonly AgentToolCall[];
    readonly preApprovedCallId?: string;
    readonly rejectedCall?: { readonly call: AgentToolCall; readonly reason: string };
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

  const inputs = structuredClone(options.inputs);
  const runId = resumeState?.runId ?? options.runId ?? randomUUID();
  const rounds: AgentRound[] = resumeState ? structuredClone([...resumeState.initialRounds]) : [];
  const projectedRounds: AgentRound[] = resumeState ? structuredClone([...resumeState.initialProjectedRounds]) : [];
  const steps: AgentStepManifest[] = [];
  let startStep = resumeState?.startStep ?? 0;

  if (!resumeState && options.resumeFromJournal && options.stepJournal) {
    const journaled = options.stepJournal.loadSteps(runId);
    for (const entry of journaled) {
      rounds.push(structuredClone(entry.canonicalRound));
      projectedRounds.push(structuredClone(entry.projectedRound));
      steps.push(structuredClone(entry.manifest));
      startStep = Math.max(startStep, entry.step + 1);
    }
  }

  const retry = { remaining: maxRetries, irreversible: rounds.length > 0 };
  let disableToolsForFinalConvergence = false;
  let pendingStepResume = resumeState?.pendingStepResume;

  options.onLifecycleEvent?.({ kind: "turn_start", runId });

  for (let step = startStep; step < maxSteps; step++) {
    const compiled: KernelStepCompilation = await abortable(async () => {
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
        tools: disableToolsForFinalConvergence ? [] : options.tools,
        audience: options.audience,
        contextBudgetChars: options.contextBudgetChars,
        profile: options.profile,
        modelIdentity: { ...model.identity, ...(options.modelId ? { requestedId: options.modelId } : {}) },
        projections: options.projections
      });
      return { request, bound: new Map(), canSend: () => true };
    }, signal);

    if (compiled.compactedRounds && compiled.compactedRoundCount && compiled.compactedRoundCount > 0) {
      projectedRounds.splice(0, projectedRounds.length, ...structuredClone(compiled.compactedRounds));
      options.onLifecycleEvent?.({
        kind: "context_compacted",
        runId,
        step,
        compactedRoundCount: compiled.compactedRoundCount
      });
    }

    const { request, bound, canSend } = compiled;
    steps.push(request.manifest);
    options.onStep?.(structuredClone(request.manifest));
    options.onLifecycleEvent?.({ kind: "step_start", runId, step, manifest: structuredClone(request.manifest) });

    let text: string;
    let calls: AgentToolCall[];
    const completedReceipts: SuspendedStepReceiptEntry[] = [];

    if (pendingStepResume) {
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
      calls = structuredClone([...pendingStepResume.remainingCalls]);
      retry.irreversible = true;
    } else {
      const lease = model.lease?.();
      const stepSignal = lease ? AbortSignal.any([signal, lease.signal]) : signal;
      const roundOut = await readRound(options, runId, step, model, request, retry, canSend, stepSignal, compiled.onModelRequest).finally(() =>
        lease?.dispose()
      );
      text = roundOut.text;
      calls = roundOut.calls;
    }

    const preApprovedCallId = pendingStepResume?.preApprovedCallId;
    pendingStepResume = undefined;

    const allStepCalls = [...completedReceipts.map((r) => r.call), ...calls];
    const decision =
      allStepCalls.length > 0 && completedReceipts.length > 0 && calls.length === 0
        ? "execute_tools"
        : driver({ step, text, calls: structuredClone(allStepCalls), rounds: structuredClone(rounds), signal });
    signal.throwIfAborted();
    if (decision === "execute_tools" && !allStepCalls.length) {
      throw new Error("Driver requested tools without a model tool call");
    }

    // Execute remaining calls in batches: parallel for consecutive read_only_safe/concurrencySafe, barrier for writes & HITL checks.
    let callIdx = 0;
    while (callIdx < calls.length) {
      retry.irreversible = true;
      const currentCall = calls[callIdx]!;
      const currentOrdinal = completedReceipts.length;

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
      if (boundTool && currentCall.id !== preApprovedCallId) {
        const approvalDecision = boundTool.checkApproval
          ? await boundTool.checkApproval(currentCall, step)
          : boundTool.definition.requiresApproval
            ? ({ kind: "suspend_for_approval", reason: `Tool ${currentCall.name} requires explicit approval` } as const)
            : ({ kind: "allow" } as const);
        if (approvalDecision.kind === "suspend_for_approval") {
          const checkpoint: SuspendedTurnCheckpoint = {
            checkpointId: `chk_${randomUUID()}`,
            runId,
            step,
            partialStepText: text,
            inputs: structuredClone(inputs),
            rounds: structuredClone(rounds),
            projectedRounds: structuredClone(projectedRounds),
            completedReceiptsInStep: structuredClone(completedReceipts),
            blockedCall: structuredClone(currentCall),
            remainingCallsInStep: structuredClone(calls.slice(callIdx + 1)),
            reason: approvalDecision.reason
          };
          options.stepJournal?.saveSuspendedCheckpoint?.(checkpoint);
          options.onLifecycleEvent?.({ kind: "hitl_suspended", runId, step, checkpoint });
          options.onLifecycleEvent?.({ kind: "turn_finish", runId, stopReason: "suspended_for_approval" });
          return {
            rounds,
            steps,
            stopReason: "suspended_for_approval",
            goalVerification: "unverified",
            suspendedCheckpoint: checkpoint
          };
        }
      }

      // Gather contiguous concurrency-safe batch if none require approval
      if (isCallConcurrencySafe(boundTool)) {
        const batch: Array<{ call: AgentToolCall; bound: KernelDispatchedTool | undefined; ordinal: number }> = [];
        let scan = callIdx;
        while (scan < calls.length) {
          const cand = calls[scan]!;
          const candBound = bound.get(cand.name);
          if (!isCallConcurrencySafe(candBound)) break;
          if (cand.id !== preApprovedCallId) {
            const candApproval = candBound?.checkApproval
              ? await candBound.checkApproval(cand, step)
              : candBound?.definition.requiresApproval
                ? ({ kind: "suspend_for_approval", reason: "Requires approval" } as const)
                : ({ kind: "allow" } as const);
            if (candApproval.kind === "suspend_for_approval") break;
          }
          batch.push({ call: cand, bound: candBound, ordinal: currentOrdinal + (scan - callIdx) });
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
            const receipt = await dispatchTool(
              item.call,
              item.bound,
              options,
              Boolean(stepCompiler),
              step,
              item.ordinal
            );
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
      const receipt = await dispatchTool(
        currentCall,
        boundTool,
        options,
        Boolean(stepCompiler),
        step,
        currentOrdinal
      );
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
    options.stepJournal?.appendStep({
      runId,
      step,
      canonicalRound: structuredClone(canonical),
      projectedRound: structuredClone(projected),
      manifest: structuredClone(request.manifest)
    });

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
          return { rounds, steps, stopReason: "finished", goalVerification, output };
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
      return { rounds, steps, stopReason: "finished", goalVerification };
    }
  }
  options.onLifecycleEvent?.({ kind: "turn_finish", runId, stopReason: "step_limit" });
  return { rounds, steps, stopReason: "step_limit", goalVerification: "unverified" };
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
  options.stepJournal?.deleteSuspendedCheckpoint?.(checkpoint.checkpointId);
  const modifiedCall: AgentToolCall =
    decision.action === "approve" && decision.modifiedInput !== undefined
      ? { ...structuredClone(checkpoint.blockedCall), input: structuredClone(decision.modifiedInput) }
      : structuredClone(checkpoint.blockedCall);

  const resumeState: InternalLoopResumeState = {
    runId: checkpoint.runId,
    startStep: checkpoint.step,
    initialRounds: checkpoint.rounds,
    initialProjectedRounds: checkpoint.projectedRounds,
    pendingStepResume:
      decision.action === "approve"
        ? {
            partialStepText: checkpoint.partialStepText,
            completedReceipts: checkpoint.completedReceiptsInStep,
            remainingCalls: [modifiedCall, ...checkpoint.remainingCallsInStep],
            preApprovedCallId: modifiedCall.id
          }
        : {
            partialStepText: checkpoint.partialStepText,
            completedReceipts: checkpoint.completedReceiptsInStep,
            remainingCalls: checkpoint.remainingCallsInStep,
            rejectedCall: {
              call: checkpoint.blockedCall,
              reason: decision.reason ?? "Declined by owner"
            }
          }
  };

  return executeAgentLoop(
    {
      ...options,
      runId: checkpoint.runId,
      inputs: checkpoint.inputs
    },
    resumeState
  );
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
    if (rec.result.status === "failed") continue;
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
