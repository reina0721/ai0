import { z } from "zod";
import { PrincipalTrustSchema, TaintLevelSchema, type TaintLevel } from "../control-plane/index.js";
import { AudienceScopeSchema, type AudienceScope } from "../core-v0/primitives.js";
import { CapabilityRiskSchema, type CapabilityRisk } from "../plugin-manifests/index.js";
import type {
  AgentMessageContent,
  AgentPromptInput,
  AgentRound,
  AgentToolCall,
  AgentToolResult,
  AuthorityRole
} from "./index.js";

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

export interface AgentToolExecutionContext {
  readonly audience: AudienceScope;
  readonly scope?: AgentToolScope;
  readonly runId?: string;
  readonly callId?: string;
  readonly activeTurnTaint?: TaintLevel;
}

export interface ArtifactOffloadEntry {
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
  | { readonly action: "allow" }
  | { readonly action: "block"; readonly reason: string }
  | { readonly action: "suspend_for_approval"; readonly reason: string };

export interface AgentExecutionGuard {
  readonly priority?: number;
  beforeToolCall?(context: {
    readonly step: number;
    readonly call: AgentToolCall;
    readonly priorRounds: readonly AgentRound[];
    readonly audience: AudienceScope;
    readonly activeTurnTaint: TaintLevel;
  }): AgentExecutionGuardDecision | Promise<AgentExecutionGuardDecision>;
  afterToolCall?(context: {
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
  contribute(step: { step: number; audience: AudienceScope; signal: AbortSignal }):
    readonly AgentContextFragment[] | Promise<readonly AgentContextFragment[]>;
}

export type AgentRequestMessage =
  | { role: AuthorityRole; content: AgentMessageContent }
  | { role: "assistant"; content: string; calls: readonly AgentToolCall[] }
  | { role: "tool"; callId: string; name: string; result: AgentToolResult };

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

export interface AgentStepManifest {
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
  step: number;
  messages: readonly AgentRequestMessage[];
  tools: readonly AgentToolAdvertisement[];
  output?: AgentStepManifest["output"];
  manifest: AgentStepManifest;
  signal: AbortSignal;
  /** A host-provided transport records the serialized request for this exact step. */
  wrapFetch?: (provider: string, send?: typeof fetch) => typeof fetch;
  /** Compatibility projections for callback adapters. Both contain model-visible material only. */
  prompt: { system: string[]; developer: string[]; users: string[]; observations: { content: string }[] };
  rounds: readonly AgentRound[];
}

export type AgentModelEvent =
  | { kind: "delta"; text: string }
  | { kind: "reasoning_delta"; text: string }
  | AgentToolCall
  | { kind: "finish" }
  | { kind: "error"; message: string; status?: number }
  | { kind: "cancelled"; reason?: string };

export interface AgentModelAdapter {
  capabilities?: {
    tools: boolean;
    structuredOutput: boolean;
    vision?: boolean;
    audio?: boolean;
    reasoning?: boolean;
  };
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

export interface AgentSandboxCommandSpec {
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly allowNetwork?: boolean;
}

export interface AgentSandboxCommandOutcome {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut?: boolean;
}

export interface AgentSandboxDriver {
  readonly driverId: string;
  readonly priority?: number;
  executeCommand(spec: AgentSandboxCommandSpec, signal: AbortSignal): Promise<AgentSandboxCommandOutcome>;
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
    text: z.string(),
    observedAtMs: z.number().finite()
  }),
  activeTaint: TaintLevelSchema,
  exposedMemoryIds: z.array(checkpointIdentifier),
  toolScope: AgentToolScopeSchema.optional(),
  scoped: z.object({
    modelPackageId: checkpointIdentifier.optional(),
    modelInstanceId: checkpointIdentifier.optional(),
    modelId: checkpointIdentifier.optional(),
    usesRequestModel: z.boolean(),
    outputProfile: z.object({ id: checkpointIdentifier, version: checkpointIdentifier }).optional(),
    manualPackageIds: z.array(checkpointIdentifier).optional(),
    maxSteps: z.number().int().positive(),
    usesRequestApproval: z.boolean(),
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

export interface SuspendedTurnCheckpoint {
  readonly checkpointId: string;
  readonly runId: string;
  readonly step: number;
  readonly partialStepText: string;
  readonly inputs: readonly AgentPromptInput[];
  readonly rounds: readonly AgentRound[];
  readonly projectedRounds: readonly AgentRound[];
  readonly completedReceiptsInStep: readonly SuspendedStepReceiptEntry[];
  readonly blockedCall: AgentToolCall;
  readonly remainingCallsInStep: readonly AgentToolCall[];
  readonly reason: string;
  /** Present when a composed runtime journals the enclosing observation and authority. */
  readonly recoveryContext?: SuspendedTurnRecoveryContext;
}

export type ApprovalResumeDecision =
  | { readonly action: "approve"; readonly modifiedInput?: unknown }
  | { readonly action: "reject"; readonly reason?: string };

export interface PendingApprovalSummary {
  readonly checkpointId: string;
  readonly sessionId: string;
  readonly toolName: string;
  readonly createdAtMs: number;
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
      readonly stopReason: "finished" | "step_limit" | "suspended_for_approval";
    };

export interface AgentToolProvider {
  tools: readonly AgentToolDefinition[];
}
export type AgentToolDefinitions = AgentToolProvider;
export interface AgentSkillManual {
  id: string;
  instructions: string;
  allowedTools?: readonly string[];
}

// ---------------------------------------------------------------------------
// 1:1 Shared Facet Contracts (Consumed by Core & Re-exported by @ai0/sdk)
// ---------------------------------------------------------------------------

export const agentModelAdapterContract = {
  owner: "agent",
  name: "model_adapter",
  version: 1,
  parse(raw: unknown): AgentModelAdapter {
    const adapter = raw as AgentModelAdapter | null;
    if (
      typeof adapter?.model !== "function" ||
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

export const agentSandboxDriverContract = {
  owner: "agent",
  name: "sandbox_driver",
  version: 1,
  parse(raw: unknown): AgentSandboxDriver {
    const driver = raw as AgentSandboxDriver | null;
    if (
      !driver ||
      typeof driver.driverId !== "string" ||
      !driver.driverId.trim() ||
      typeof driver.executeCommand !== "function" ||
      (driver.priority !== undefined && !Number.isFinite(driver.priority))
    ) {
      throw new TypeError("Invalid agent.sandbox_driver");
    }
    return driver;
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
