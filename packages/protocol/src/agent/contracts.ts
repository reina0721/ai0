import { z } from "zod";
import { PrincipalTrustSchema, TaintLevelSchema, type TaintLevel } from "../control-plane/index.js";
import { AudienceScopeSchema, type AudienceScope } from "../core-v0/primitives.js";
import { CapabilityRiskSchema, SkillInvocationPolicySchema, SkillOriginTrustSchema, type CapabilityRisk } from "../plugin-manifests/index.js";
import type {
  AgentTokenUsage,
  AgentMessageContent,
  AgentPromptInput,
  AgentRound,
  AgentToolCall,
  AgentToolResult,
  AuthorityRole
} from "./index.js";
import type { WorkspaceChangePreview } from "../extensions/workspace.js";

/** The serializable description and its executable boundary validator travel together. */
export interface AgentValueSchema {
  readonly jsonSchema: Readonly<Record<string, unknown>>;
  parse(input: unknown): unknown;
}

export interface AgentOutputProfile {
  id: string;
  version: string;
  schema?: Readonly<Record<string, unknown>>;
  parse(text: string): unknown;
}

export interface AgentToolCompensationContext {
  readonly scope?: AgentToolScope;
  readonly call: AgentToolCall;
  readonly value: unknown;
  readonly audience: AudienceScope;
}

/** Ownership verified by the caller hosting the turn, independent of tool input. */
export const AgentToolScopeSchema = z.object({
  instanceId: z.string().min(1),
  target: z.enum(["live", "sandbox", "local"]),
  sessionId: z.string().min(1),
  principalId: z.string().min(1),
  principalTrust: PrincipalTrustSchema,
  audience: AudienceScopeSchema
});
export type AgentToolScope = Readonly<z.infer<typeof AgentToolScopeSchema>>;

export function sameAgentToolScope(left: AgentToolScope, right: AgentToolScope): boolean {
  return left.instanceId === right.instanceId && left.target === right.target && left.sessionId === right.sessionId &&
    left.principalId === right.principalId && left.principalTrust === right.principalTrust && left.audience === right.audience;
}

export interface AgentUsageEntry {
  readonly stepId: string;
  readonly usage?: AgentTokenUsage;
}
export interface AgentUsageLedger {
  readonly maxRunTokens?: number;
  fork(): AgentUsageLedger;
  record(entry: AgentUsageEntry): void;
  entries(): AgentUsageEntry[];
  total(): AgentTokenUsage | undefined;
  unmetered(): number;
  exhausted(): boolean;
}

export interface AgentToolExecutionContext {
  /** Shared only with the host's subagent delegation tools. */
  readonly usageLedger?: AgentUsageLedger;
  /** Current host view for the runtime's intrinsic skill controls. */
  readonly allowsSkill?: (packageId: string) => boolean;
  readonly step?: number;
  readonly backgroundJobs?: AgentBackgroundJobProducer;
  readonly media?: AgentMediaWriter;
  readonly audience: AudienceScope;
  readonly scope?: AgentToolScope;
  readonly runId?: string;
  readonly callId?: string;
  readonly callOrdinal?: number;
  readonly activeTurnTaint?: TaintLevel;
}

export interface AgentBackgroundJobSpec {
  readonly name: string;
  run(job: { signal: AbortSignal; write(stream: "stdout" | "stderr", chunk: Uint8Array): void }): Promise<unknown>;
}

/** Granted only during execution of an authorized side-effecting tool. */
export interface AgentBackgroundJobProducer {
  start(spec: AgentBackgroundJobSpec): { jobId: string };
}

export interface AgentMediaWriter {
  save(mimeType: string, bytes: Uint8Array): { artifactId: string; byteLength: number; mimeType: string };
}

export interface ArtifactOffloadEntry {
  readonly mediaMimeType?: string;
  readonly artifactId: string;
  readonly callId: string;
  readonly runId?: string;
  readonly toolName: string;
  readonly byteLength: number;
  readonly fullContent: string;
  readonly previewText: string;
  readonly scope?: AgentToolScope;
  readonly taint?: TaintLevel;
  readonly provenanceRefs?: { readonly memoryIds: readonly string[]; readonly eventIds: readonly string[] };
}

export interface AgentToolDefinition {
  name: string;
  description: string;
  capabilityRisk?: CapabilityRisk;
  resultTaint?: TaintLevel;
  /** Safe to execute concurrently alongside other read-only / concurrencySafe calls in the same round. */
  concurrencySafe?: boolean;
  /** Cooperative deadline in milliseconds for this tool invocation. */
  timeoutMs?: number;
  /** Explicitly suspend the turn for human approval unless pre-approved for this run. */
  requiresApproval?: boolean;
  dynamicCapabilityContract?: {
    readonly namespace: string;
    readonly name: string;
    readonly version: number;
  };
  inputSchema: AgentValueSchema;
  resultSchema: AgentValueSchema;
  execute(
    call: AgentToolCall,
    signal: AbortSignal,
    context?: AgentToolExecutionContext
  ): AgentToolResult | Promise<AgentToolResult>;
  project(value: unknown, context?: AgentToolExecutionContext): unknown;
  /** Optional Saga compensation action invoked on explicit undo/abort rollback of external side effects. */
  compensate?(context: AgentToolCompensationContext, signal: AbortSignal): void | Promise<void>;
}

export type AgentExecutionGuardDecision =
  | { readonly action: "allow"; readonly notice?: string }
  | { readonly action: "block"; readonly reason: string }
  | { readonly action: "suspend_for_approval"; readonly reason: string };

export interface AgentExecutionGuard {
  readonly priority?: number;
  beforeToolCall?(context: {
    readonly runId: string;
    readonly step: number;
    readonly call: AgentToolCall;
    readonly priorRounds: readonly AgentRound[];
    readonly audience: AudienceScope;
    readonly activeTurnTaint: TaintLevel;
  }): AgentExecutionGuardDecision | Promise<AgentExecutionGuardDecision>;
  afterToolCall?(context: {
    readonly runId: string;
    readonly step: number;
    readonly call: AgentToolCall;
    readonly result: AgentToolResult;
    readonly audience: AudienceScope;
  }): AgentToolResult | void | Promise<AgentToolResult | void>;
}

export interface AgentToolAdvertisement {
  name: string;
  description: string;
  inputSchema: Readonly<Record<string, unknown>>;
}

export interface AgentContextFragment {
  taint?: TaintLevel;
  id: string;
  version: string;
  content: AgentMessageContent;
  audience?: AudienceScope;
  maxChars?: number;
  provenanceRefs?: {
    readonly memoryIds?: readonly string[];
    readonly eventIds?: readonly string[];
    readonly toolCallIds?: readonly string[];
  };
}

export interface AgentContextContributor {
  isCurrent?(item: AgentContextFragment, scope?: AgentToolScope, runId?: string): boolean;
  /** Begin acknowledging the fragments of an actual outbound request. Previews never call this hook. */
  onRequest?(scope?: AgentToolScope, runId?: string): void;
  onIncluded?(item: AgentContextFragment, scope?: AgentToolScope, runId?: string): void;
  contribute(step: { step: number; audience: AudienceScope; signal: AbortSignal; scope?: AgentToolScope; runId?: string }):
    readonly AgentContextFragment[] | Promise<readonly AgentContextFragment[]>;
}

export type AgentRequestMessage =
  | { role: AuthorityRole; content: AgentMessageContent }
  | { role: "assistant"; content: string; calls: readonly AgentToolCall[]; authoredReference?: true }
  | { role: "tool"; callId: string; name: string; result: AgentToolResult };

/** A host-admitted, settled conversation turn. Tool results are model projections. */
export interface AgentReplayTurn {
  readonly sourceEventId?: string;
  readonly coveredSourceEventIds?: readonly string[];
  readonly user?: AgentMessageContent;
  readonly userRole?: "user" | "untrusted_observation";
  readonly rounds: readonly AgentRound[];
  readonly taint?: TaintLevel;
}

export interface AgentHistoryCompaction {
  readonly summary: string;
  readonly coveredSourceEventIds: readonly string[];
}

export interface AgentFragmentTrace {
  id: string;
  source: string;
  version: string;
  role: AuthorityRole;
  reason: "included" | "trimmed" | "budget" | "audience" | "replaced" | "revoked";
  chars: number;
  fingerprint: string;
  sourceKind?: "input" | "extension";
  generation?: number;
  originalChars?: number;
  maxChars?: number;
  sentFingerprint?: string;
  messageIndex?: number;
}

export interface AgentContextProvenanceStamp {
  readonly memoryIds: readonly string[];
  readonly eventIds: readonly string[];
  readonly toolCallIds: readonly string[];
}

export interface AgentInputBudget {
  size: number;
  unit: "tokens" | "bytes";
  maxInputTokens?: number;
}

export interface AgentStepManifest {
  usage?: AgentTokenUsage;
  /** Measured child requests first observed while settling this step, kept for journal recovery. */
  descendantUsage?: readonly AgentUsageEntry[];
  inputBudget?: AgentInputBudget;
  prunedToolResults?: { trigger: "pressure" | "context_overflow"; count: number; removedCodePoints: number };
  requestRecovery?: { reason: "context_overflow"; previousFingerprint: string; before: AgentInputBudget; after: AgentInputBudget };
  /** Decisions made while projecting domain state into the request inputs. Body capture is separate. */
  projections?: readonly {
    id: string;
    source?: string;
    version: string;
    role: string;
    reason: string;
    fingerprint?: string;
    budget?: number;
  }[];
  responseContract?: string;
  stepId: string;
  step: number;
  model: { id: string; generation?: number; requestedId?: string };
  contextBudgetChars?: number;
  /** Deterministic prefix hash of invariant system/developer + tool schemas for KV-cache discipline auditing. */
  prefixFingerprint?: string;
  /** Automatically captured context lineage consumed by this inference step. */
  contextProvenance?: AgentContextProvenanceStamp;
  fragments: readonly AgentFragmentTrace[];
  tools: readonly { name: string; packageId: string; generation: number; capabilityRisk?: CapabilityRisk }[];
  output?: { id: string; version: string; schema?: Readonly<Record<string, unknown>> };
  /** Hash of ordered input, history (including projected tool receipts), schemas and output contract. */
  fingerprint: string;
}

export interface PreparedAgentRequest {
  /** Resolves authorized binary content at the transport boundary, never into a journal or manifest. */
  resolveMedia?(callId: string, artifactId: string): { mimeType: string; data: string } | undefined;
  step: number;
  messages: readonly AgentRequestMessage[];
  tools: readonly AgentToolAdvertisement[];
  output?: AgentStepManifest["output"];
  manifest: AgentStepManifest;
  signal: AbortSignal;
  /** Indicates that the host transport already records this exact model step. */
  transportTraced?: boolean;
  /** A host-provided transport rechecks grants before sending the serialized request. */
  wrapFetch?: (provider: string, send?: typeof fetch) => typeof fetch;
  /** Compatibility projections for callback adapters. Both contain model-visible material only. */
  prompt: { system: string[]; developer: string[]; users: string[]; observations: { content: string }[] };
  rounds: readonly AgentRound[];
}

export type AgentModelEvent =
  | { kind: "delta"; text: string }
  | { kind: "reasoning_delta"; text: string }
  | AgentToolCall
  | { kind: "finish"; usage?: AgentTokenUsage }
  | { kind: "error"; message: string; status?: number; code?: "MODEL_CONTEXT_LIMIT" }
  | { kind: "cancelled"; reason?: string };

export interface AgentModelAdapter {
  capabilities?: {
    tools: boolean;
    structuredOutput: boolean;
    vision?: boolean;
    audio?: boolean;
    reasoning?: boolean;
  };
  /** Returns the input budget and measurement for this routed model, including tool schemas. */
  measureInput?(request: Pick<PreparedAgentRequest, "messages" | "tools" | "output">): {
    tokens: number;
    maxInputTokens: number;
  } | undefined;
  model(request: PreparedAgentRequest): AsyncIterable<AgentModelEvent>;
}

// ---------------------------------------------------------------------------
// Distilled `xsai` Atomic Modality Adapter Contracts (Embedding / ASR / TTS)
// ---------------------------------------------------------------------------

export interface AgentEmbeddingRequest {
  readonly texts: readonly string[];
  readonly dimensions?: number;
  readonly signal: AbortSignal;
}

export interface AgentEmbeddingResult {
  readonly vectors: readonly (readonly number[])[];
  readonly modelId: string;
  readonly dimensions: number;
}

export interface AgentEmbeddingAdapter {
  readonly priority?: number;
  readonly modelId?: string;
  readonly dimensions?: number;
  embed(request: AgentEmbeddingRequest): Promise<AgentEmbeddingResult>;
}

export interface AgentTranscriptionSegment {
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
}

export interface AgentTranscriptionRequest {
  readonly audio: Uint8Array | string;
  readonly mimeType: string;
  readonly language?: string;
  readonly prompt?: string;
  readonly signal: AbortSignal;
}

export interface AgentTranscriptionResult {
  readonly text: string;
  readonly language?: string;
  readonly durationMs?: number;
  readonly segments?: readonly AgentTranscriptionSegment[];
  readonly modelId?: string;
}

export interface AgentTranscriptionAdapter {
  readonly priority?: number;
  readonly modelId?: string;
  transcribe(request: AgentTranscriptionRequest): Promise<AgentTranscriptionResult>;
}

export interface AgentSpeechSynthesisRequest {
  readonly text: string;
  readonly voiceId?: string;
  readonly format?: "mp3" | "wav" | "pcm" | "opus";
  readonly speed?: number;
  readonly styleTag?: string;
  readonly signal: AbortSignal;
}

export interface AgentSpeechChunk {
  readonly chunk: Uint8Array;
  readonly mimeType: string;
  readonly charOffsetEnd?: number;
  readonly durationMs?: number;
}

export interface AgentSpeechAdapter {
  readonly priority?: number;
  readonly modelId?: string;
  readonly supportedVoices?: readonly string[];
  synthesize(request: AgentSpeechSynthesisRequest): AsyncIterable<AgentSpeechChunk>;
}

export interface AgentImageGenerationRequest {
  readonly prompt: string;
  readonly size?: string;
  readonly n?: number;
  readonly responseFormat?: "b64_json" | "url";
  readonly signal: AbortSignal;
}

export interface AgentGeneratedImage {
  readonly mimeType: string;
  readonly dataOrUri: string;
  readonly revisedPrompt?: string;
}

export interface AgentImageGenerationResult {
  readonly images: readonly AgentGeneratedImage[];
  readonly modelId: string;
}

export interface AgentImageGenerationAdapter {
  readonly priority?: number;
  readonly modelId?: string;
  generateImage(request: AgentImageGenerationRequest): Promise<AgentImageGenerationResult>;
}

// ---------------------------------------------------------------------------
// Context Compaction, Execution Sandboxing, HITL Checkpoints & Stream Events
// ---------------------------------------------------------------------------

export interface AgentContextCompactionInput {
  readonly rounds: readonly AgentRound[];
  readonly trigger?: "pressure" | "context_overflow";
  readonly targetMaxChars: number;
  readonly keepRecentRounds: number;
  readonly signal: AbortSignal;
}

export interface AgentContextCompactionResult {
  readonly summaryText: string;
  readonly retainedRounds: readonly AgentRound[];
  readonly compactedRoundCount: number;
}

export interface AgentContextCompactor {
  readonly priority?: number;
  compact(input: AgentContextCompactionInput): AgentContextCompactionResult | Promise<AgentContextCompactionResult>;
}

export interface SuspendedStepReceiptEntry {
  readonly call: AgentToolCall;
  readonly canonical: AgentToolResult;
  readonly projected: AgentToolResult;
}

const checkpointIdentifier = z.string().min(1);
export const SuspendedTurnRecoveryContextSchema = z.object({
  version: z.literal(1),
  sessionId: checkpointIdentifier,
  observation: z.object({
    eventId: checkpointIdentifier,
    channelId: checkpointIdentifier,
    principalId: checkpointIdentifier,
    principalTrust: PrincipalTrustSchema,
    audienceScope: AudienceScopeSchema,
    taintLevel: TaintLevelSchema,
    interactionFrame: z.string().optional(),
    dynamicContractId: z.string().optional(),
    replayUserRole: z.literal("untrusted_observation").optional(),
    text: z.string(),
    observedAtMs: z.number().finite()
  }),
  activeTaint: TaintLevelSchema,
  exposedMemoryIds: z.array(checkpointIdentifier),
  toolScope: AgentToolScopeSchema.optional(),
  skillPins: z.array(z.object({
    packageId: checkpointIdentifier,
    documentDigest: z.string().regex(/^[a-f0-9]{64}$/u),
    originTrust: SkillOriginTrustSchema.optional()
  })).optional(),
  scoped: z.object({
    modelPackageId: checkpointIdentifier.optional(),
    modelInstanceId: checkpointIdentifier.optional(),
    modelId: checkpointIdentifier.optional(),
    usesRequestModel: z.boolean(),
    outputProfile: z.object({ id: checkpointIdentifier, version: checkpointIdentifier }).optional(),
    manualPackageIds: z.array(checkpointIdentifier).optional(),
    maxSteps: z.number().int().positive(),
    usesRequestApproval: z.boolean(),
    allowUserQuestions: z.boolean().optional(),
    channelRun: z.boolean().optional(),
    tools: z.array(z.object({
      name: checkpointIdentifier,
      packageId: checkpointIdentifier,
      capabilityRisk: CapabilityRiskSchema.optional()
    }))
  }).optional()
}).refine(({ activeTaint, observation }) =>
  TaintLevelSchema.options.indexOf(activeTaint) >= TaintLevelSchema.options.indexOf(observation.taintLevel),
  { path: ["activeTaint"], message: "The taint watermark must preserve the observation taint" }
);
export type SuspendedTurnRecoveryContext = z.infer<typeof SuspendedTurnRecoveryContextSchema>;

export const AgentUserQuestionItemSchema = z.object({
  id: z.string().trim().min(1).max(96),
  question: z.string().trim().min(1).max(1000),
  header: z.string().trim().min(1).max(80).optional(),
  detail: z.string().trim().min(1).max(10000).optional(),
  options: z.array(z.object({
    id: z.string().trim().min(1).max(96).optional(),
    label: z.string().trim().min(1).max(120),
    description: z.string().trim().max(500).optional()
  }).strict()).min(1).max(8).optional(),
  multiSelect: z.boolean().optional(),
  intent: z.object({
    kind: z.literal("plan_review"),
    approveOptionId: z.string().trim().min(1).max(120).optional(),
    approveOptionLabel: z.string().trim().min(1).max(120).optional()
  }).strict().optional()
}).strict().superRefine((question, context) => {
  const options = question.options ?? [];
  if (new Set(options.map(agentUserQuestionOptionId)).size !== options.length || new Set(options.map(option => option.label)).size !== options.length) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "Question option IDs and labels must be unique" });
  }
  if (question.intent) {
    const { approveOptionId, approveOptionLabel } = question.intent;
    const approvalOption = options.find(option => (!approveOptionId || agentUserQuestionOptionId(option) === approveOptionId) &&
      (!approveOptionLabel || option.label === approveOptionLabel));
    if (!question.detail || question.multiSelect || (!approveOptionId && !approveOptionLabel) || !approvalOption) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: "Plan review requires plan details and a single-choice approval option" });
    }
  }
});

export function agentUserQuestionOptionId(option: { id?: string; label: string }): string { return option.id ?? option.label; }

export const AgentUserQuestionsSchema = z.array(AgentUserQuestionItemSchema).min(1).max(3)
  .refine(questions => new Set(questions.map(question => question.id)).size === questions.length, "Question IDs must be unique");
export type AgentUserQuestionItem = z.infer<typeof AgentUserQuestionItemSchema>;

export const AgentUserQuestionAnswersSchema = z.array(z.object({
  id: z.string().min(1).max(96),
  selected: z.array(z.string().min(1).max(120)).max(8),
  custom: z.string().trim().min(1).max(4000).optional()
}).strict()).min(1).max(3);
export type AgentUserQuestionAnswerItem = z.infer<typeof AgentUserQuestionAnswersSchema>[number];

export function validateAgentUserQuestionAnswers(
  questions: readonly AgentUserQuestionItem[],
  answers: unknown
): AgentUserQuestionAnswerItem[] {
  const parsed = AgentUserQuestionAnswersSchema.parse(answers);
  if (parsed.length !== questions.length || new Set(parsed.map(answer => answer.id)).size !== parsed.length) {
    throw new TypeError("Every question must have exactly one answer");
  }
  return questions.map(question => {
    const answer = parsed.find(item => item.id === question.id);
    const optionIds = question.options?.map(agentUserQuestionOptionId) ?? [];
    if (!answer || (!answer.selected.length && !answer.custom) ||
      (!question.multiSelect && answer.selected.length + Number(Boolean(answer.custom)) > 1) ||
      new Set(answer.selected).size !== answer.selected.length || !answer.selected.every(id => optionIds.includes(id))) {
      throw new TypeError(`Invalid answer for question ${question.id}`);
    }
    return { ...answer, selected: optionIds.filter(id => answer.selected.includes(id)) };
  });
}

export type AgentSuspensionKind = "tool_approval" | "user_question";

export interface SuspendedTurnCheckpointBase {
  readonly workspaceBaseline?: WorkspaceTurnBaseline;
  readonly usageEntries?: readonly AgentUsageEntry[];
  readonly maxRunTokens?: number;
  readonly checkpointId: string;
  readonly runId: string;
  readonly step: number;
  readonly partialStepText: string;
  readonly inputs: readonly AgentPromptInput[];
  readonly rounds: readonly AgentRound[];
  readonly projectedRounds: readonly AgentRound[];
  readonly activeTaint?: TaintLevel;
  readonly completedReceiptsInStep: readonly SuspendedStepReceiptEntry[];
  readonly blockedCall: AgentToolCall;
  readonly remainingCallsInStep: readonly AgentToolCall[];
  readonly reason: string;
  /** Present when a composed runtime journals the enclosing observation and authority. */
  readonly recoveryContext?: SuspendedTurnRecoveryContext;
}

export type SuspendedTurnCheckpoint = SuspendedTurnCheckpointBase & (
  | { readonly suspensionKind?: "tool_approval"; readonly questions?: never }
  | { readonly suspensionKind: "user_question"; readonly questions: readonly AgentUserQuestionItem[] }
);

export type ApprovalResumeDecision =
  | { readonly action: "approve"; readonly modifiedInput?: unknown }
  | { readonly action: "reject"; readonly reason?: string }
  | { readonly action: "answer_questions"; readonly answers: readonly AgentUserQuestionAnswerItem[] };

export interface PendingApprovalSummary {
  readonly checkpointId: string;
  readonly sessionId: string;
  readonly toolName: string;
  readonly createdAtMs: number;
  readonly suspensionKind?: AgentSuspensionKind;
  readonly questions?: readonly AgentUserQuestionItem[];
}

export interface PendingApprovalsPage {
  readonly approvals: readonly PendingApprovalSummary[];
  readonly total: number;
  readonly nextCursor?: string;
}

export type AgentStreamLifecycleEvent =
  | { readonly kind: "turn_start"; readonly runId: string }
  | { readonly kind: "step_start"; readonly runId: string; readonly step: number; readonly manifest: AgentStepManifest }
  | { readonly kind: "reasoning_delta"; readonly runId: string; readonly step: number; readonly text: string }
  | { readonly kind: "text_delta"; readonly runId: string; readonly step: number; readonly text: string }
  | { readonly kind: "tool_results_pruned"; readonly runId: string; readonly step: number; readonly count: number; readonly removedCodePoints: number }
  | { readonly kind: "model_request_recompiled"; readonly runId: string; readonly step: number; readonly previousFingerprint: string; readonly fingerprint: string; readonly reason: "context_overflow"; readonly before: AgentInputBudget; readonly after: AgentInputBudget }
  | {
      readonly kind: "tool_execution_start";
      readonly runId: string;
      readonly step: number;
      readonly call: AgentToolCall;
      readonly parallelBatchSize: number;
    }
  | {
      readonly kind: "tool_execution_end";
      readonly runId: string;
      readonly step: number;
      readonly call: AgentToolCall;
      readonly status: AgentToolResult["status"];
    }
  | {
      readonly kind: "artifact_offloaded";
      readonly runId: string;
      readonly step: number;
      readonly callId: string;
      readonly artifactId: string;
      readonly byteLength: number;
    }
  | {
      readonly kind: "context_compacted";
      readonly runId: string;
      readonly step: number;
      readonly compactedRoundCount: number;
    }
  | {
      readonly kind: "hitl_suspended";
      readonly runId: string;
      readonly step: number;
      readonly checkpoint: SuspendedTurnCheckpoint;
    }
  | {
      readonly kind: "turn_finish";
      readonly runId: string;
      readonly stopReason: "finished" | "step_limit" | "budget_exceeded" | "suspended_for_approval";
    };

/** Content digests and per-line fingerprints allow a suspended turn to compare its original baseline. */
export interface WorkspaceTurnBaseline {
  rootId: string;
  /** Physical workspace identity. Older records retain their path-based rootId. */
  rootDigest?: string;
  partial: boolean;
  files: {path:string; digest:string; lines?:string[]}[];
}
export interface WorkspaceMentionDigest {
  path: string;
  sha256: string;
}
export interface WorkspaceEvidencePort {
  readonly rootId?: string;
  readonly rootDigest?: string;
  isCurrent?(mentions?: readonly WorkspaceMentionDigest[]): boolean;
  mentions(text:string, signal:AbortSignal): Promise<AgentPromptInput[]>;
  snapshot(signal:AbortSignal): Promise<WorkspaceTurnBaseline>;
  compare(before:WorkspaceTurnBaseline, signal:AbortSignal): Promise<Pick<import("./index.js").TurnDeliverablesSummary,"changes"|"partial">>;
  inspect(path:string, signal:AbortSignal): Promise<Pick<import("./index.js").PresentedFile,"path"|"sha256"|"byteLength">>;
}
export interface AgentToolProvider {
  workspaceEvidence?(scope:AgentToolScope): WorkspaceEvidencePort;
  tools: readonly AgentToolDefinition[];
  closeScope?(scope: AgentToolScope): void | Promise<void>;
  isolateWorkspace?(request: {
    parentScope: AgentToolScope;
    childScope: AgentToolScope;
    signal: AbortSignal;
  }): Promise<AgentWorkspaceIsolation>;
}
export interface AgentWorkspaceIsolation {
  preview(): Promise<WorkspaceChangePreview | undefined>;
  dispose(): Promise<void>;
}
export type AgentToolDefinitions = AgentToolProvider;
export interface AgentSkillManual {
  id: string;
  instructions: string;
  allowedTools?: readonly string[];
  slug?: string;
  whenToUse?: string;
  invocationPolicy?: z.infer<typeof SkillInvocationPolicySchema>;
  originTrust?: z.infer<typeof SkillOriginTrustSchema>;
  documentDigest?: string;
  resources?: readonly string[];
  isCurrent?(): boolean;
  readResource?(path: string): string;
}

// ---------------------------------------------------------------------------
// 1:1 Shared Facet Contracts (Consumed by Core & Re-exported by @kernelbrand/sdk)
// ---------------------------------------------------------------------------

export const agentModelAdapterContract = {
  owner: "agent",
  name: "model_adapter",
  version: 1,
  parse(raw: unknown): AgentModelAdapter {
    const adapter = raw as AgentModelAdapter | null;
    if (
      typeof adapter?.model !== "function" ||
      (adapter.measureInput !== undefined && typeof adapter.measureInput !== "function") ||
      (adapter.capabilities !== undefined &&
        (typeof adapter.capabilities?.tools !== "boolean" ||
          typeof adapter.capabilities?.structuredOutput !== "boolean"))
    ) {
      throw new TypeError("Invalid agent.model_adapter");
    }
    return adapter;
  }
} as const;

export const agentEmbeddingAdapterContract = {
  owner: "agent",
  name: "embedding_adapter",
  version: 1,
  parse(raw: unknown): AgentEmbeddingAdapter {
    const adapter = raw as AgentEmbeddingAdapter | null;
    if (!adapter || typeof adapter.embed !== "function") {
      throw new TypeError("Invalid agent.embedding_adapter");
    }
    return adapter;
  }
} as const;

export const agentTranscriptionAdapterContract = {
  owner: "agent",
  name: "transcription_adapter",
  version: 1,
  parse(raw: unknown): AgentTranscriptionAdapter {
    const adapter = raw as AgentTranscriptionAdapter | null;
    if (!adapter || typeof adapter.transcribe !== "function") {
      throw new TypeError("Invalid agent.transcription_adapter");
    }
    return adapter;
  }
} as const;

export const agentSpeechAdapterContract = {
  owner: "agent",
  name: "speech_adapter",
  version: 1,
  parse(raw: unknown): AgentSpeechAdapter {
    const adapter = raw as AgentSpeechAdapter | null;
    if (!adapter || typeof adapter.synthesize !== "function") {
      throw new TypeError("Invalid agent.speech_adapter");
    }
    return adapter;
  }
} as const;

export const agentImageGenerationAdapterContract = {
  owner: "agent",
  name: "image_generation_adapter",
  version: 1,
  parse(raw: unknown): AgentImageGenerationAdapter {
    const adapter = raw as AgentImageGenerationAdapter | null;
    if (!adapter || typeof adapter.generateImage !== "function") {
      throw new TypeError("Invalid agent.image_generation_adapter");
    }
    return adapter;
  }
} as const;

export const agentContextCompactorContract = {
  owner: "agent",
  name: "context_compactor",
  version: 1,
  parse(raw: unknown): AgentContextCompactor {
    const compactor = raw as AgentContextCompactor | null;
    if (
      !compactor ||
      typeof compactor.compact !== "function" ||
      (compactor.priority !== undefined && !Number.isFinite(compactor.priority))
    ) {
      throw new TypeError("Invalid agent.context_compactor");
    }
    return compactor;
  }
} as const;

const isValueSchema = (value: AgentValueSchema) =>
  value &&
  typeof value.parse === "function" &&
  value.jsonSchema !== null &&
  typeof value.jsonSchema === "object" &&
  !Array.isArray(value.jsonSchema);

export const agentToolProviderContract = {
  owner: "agent",
  name: "tool_provider",
  version: 1,
  parse(raw: unknown): AgentToolProvider {
    const provider = raw as AgentToolProvider | null;
    if (
      !Array.isArray(provider?.tools) ||
      !provider.tools.every(
        (tool) =>
          tool &&
          typeof tool.name === "string" &&
          tool.name.length > 0 &&
          typeof tool.description === "string" &&
          typeof tool.execute === "function" &&
          (tool.capabilityRisk === undefined || CapabilityRiskSchema.safeParse(tool.capabilityRisk).success) &&
          (tool.resultTaint === undefined || TaintLevelSchema.safeParse(tool.resultTaint).success) &&
          (tool.concurrencySafe === undefined || typeof tool.concurrencySafe === "boolean") &&
          (tool.requiresApproval === undefined || typeof tool.requiresApproval === "boolean") &&
          (tool.compensate === undefined || typeof tool.compensate === "function") &&
          isValueSchema(tool.inputSchema) &&
          isValueSchema(tool.resultSchema) &&
          typeof tool.project === "function"
      )
    ) {
      throw new TypeError("Invalid agent.tool_provider");
    }
    return provider;
  }
} as const;

export const agentContextContributorContract = {
  owner: "agent",
  name: "context_contributor",
  version: 1,
  parse(raw: unknown): AgentContextContributor {
    const contributor = raw as AgentContextContributor | null;
    if (typeof contributor?.contribute !== "function") throw new TypeError("Invalid agent.context_contributor");
    return contributor;
  }
} as const;

export const agentSkillManualContract = {
  owner: "agent",
  name: "skill_manual",
  version: 1,
  parse(raw: unknown): AgentSkillManual {
    const skill = raw as AgentSkillManual | null;
    if (
      typeof skill?.id !== "string" ||
      !skill.id ||
      typeof skill.instructions !== "string" ||
      (skill.invocationPolicy !== undefined && !SkillInvocationPolicySchema.safeParse(skill.invocationPolicy).success) ||
      (skill.originTrust !== undefined && !SkillOriginTrustSchema.safeParse(skill.originTrust).success) ||
      (skill.documentDigest !== undefined && !/^[a-f0-9]{64}$/u.test(skill.documentDigest)) ||
      (skill.isCurrent !== undefined && typeof skill.isCurrent !== "function") ||
      (skill.readResource !== undefined && typeof skill.readResource !== "function") ||
      (skill.allowedTools !== undefined &&
        (!Array.isArray(skill.allowedTools) || !skill.allowedTools.every((name) => typeof name === "string")))
    ) {
      throw new TypeError("Invalid agent.skill_manual");
    }
    return skill;
  }
} as const;

export const agentExecutionGuardContract = {
  owner: "agent",
  name: "execution_guard",
  version: 1,
  parse(raw: unknown): AgentExecutionGuard {
    const guard = raw as AgentExecutionGuard | null;
    if (
      !guard ||
      (guard.priority !== undefined && !Number.isFinite(guard.priority)) ||
      (guard.beforeToolCall !== undefined && typeof guard.beforeToolCall !== "function") ||
      (guard.afterToolCall !== undefined && typeof guard.afterToolCall !== "function") ||
      (!guard.beforeToolCall && !guard.afterToolCall)
    ) {
      throw new TypeError("Invalid agent.execution_guard");
    }
    return guard;
  }
} as const;

export const AgentSubagentProfileSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/),
  developerInstructions: z.string().min(1).max(16_000),
  modelPackageId: z.string().min(1).max(256).optional(),
  allowedTools: z.array(z.string().min(1).max(256)).max(128).optional(),
  allowNetwork: z.boolean().optional(),
  maxSteps: z.number().int().min(1).max(16).optional(),
  maxDepth: z.number().int().min(1).max(8).optional(),
  outputSchema: z.record(z.unknown()).optional()
}).strict();
export type AgentSubagentProfile = Readonly<z.infer<typeof AgentSubagentProfileSchema>>;
export const agentSubagentProfileContract = {
  owner: "agent",
  name: "subagent_profile",
  version: 1,
  parse: (raw: unknown): AgentSubagentProfile => AgentSubagentProfileSchema.parse(raw)
} as const;
