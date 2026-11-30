import {
  sortFacetsByPriority,
  type DynamicContractSnapshot,
  type ExtensionCoreHost,
  type ExtensionHostView
} from "@kernelbrand/extension-core";
import type {
  AgentEmbeddingRequest,
  AgentEmbeddingResult,
  AgentModelAdapter,
  AgentSpeechChunk,
  AgentSpeechSynthesisRequest,
  AgentTranscriptionRequest,
  AgentTranscriptionResult,
  ApprovalResumeDecision,
  AudienceScope,
  SuspendedTurnCheckpoint
} from "@kernelbrand/protocol";
import {
  ExecutionIdempotencyLedger,
  type ExecutionIdempotencyStorePort
} from "../kernel/idempotency-ledger.js";
import type { AgentRunResult, ApprovedActionTurn, StepJournalPort } from "../kernel/turn-runtime.js";
import {
  InMemoryArtifactOffloadStore,
  type ArtifactOffloadStorePort
} from "./context-compactor.js";
import {
  agentEmbeddingAdapterFacet,
  agentSpeechAdapterFacet,
  agentTranscriptionAdapterFacet
} from "./facets.js";
import {
  ContextAssemblyCompiler,
  resumeAgentTurn,
  runAgentTurn,
  selectAgentModel,
  type AgentBindings,
  type AgentOptions
} from "./request-assembly.js";

export interface AgentCoreOptions {
  readonly host?: ExtensionHostView;
  readonly idempotencyStore?: ExecutionIdempotencyStorePort;
  readonly artifactStore?: ArtifactOffloadStorePort;
  readonly stepJournal?: StepJournalPort;
  readonly maxHistoryCharsBeforeCompaction?: number;
  readonly defaultModelPackageIds?: readonly string[];
}

/**
 * Cohesive AgentCore uniting lifecycle, 5-modality model ports (`model / embedding / transcription / speech`),
 * dynamic `agent_capability` contract discovery/validation, context compaction & artifact offloading,
 * parallel read-only tool dispatch, HITL suspend/resume checkpoints, Z-axis execution guards,
 * and step-exact `ExecutionIdempotencyLedger` replay safety.
 */
export class AgentCore {
  readonly host?: ExtensionHostView;
  readonly compiler: ContextAssemblyCompiler;
  readonly idempotencyLedger: ExecutionIdempotencyLedger;
  readonly artifactStore: ArtifactOffloadStorePort;
  readonly stepJournal?: StepJournalPort;

  private active = true;
  private hostRevisionCounter = 0;
  private defaultModelPackageIds: readonly string[];
  private maxHistoryCharsBeforeCompaction?: number;
  private unsubscribeHost?: () => void;

  constructor(options: AgentCoreOptions = {}) {
    this.host = options.host;
    this.compiler = new ContextAssemblyCompiler();
    this.idempotencyLedger = new ExecutionIdempotencyLedger(options.idempotencyStore);
    this.artifactStore = options.artifactStore ?? new InMemoryArtifactOffloadStore();
    this.stepJournal = options.stepJournal;
    this.maxHistoryCharsBeforeCompaction = options.maxHistoryCharsBeforeCompaction;
    this.defaultModelPackageIds = options.defaultModelPackageIds ?? [];

    const maybeCoreHost = options.host as Partial<ExtensionCoreHost> | undefined;
    if (typeof maybeCoreHost?.onDidChange === "function") {
      this.unsubscribeHost = maybeCoreHost.onDidChange(() => {
        this.hostRevisionCounter += 1;
      });
    }
  }

  get isActive(): boolean {
    return this.active;
  }

  get observedHostChanges(): number {
    return this.hostRevisionCounter;
  }

  start(): void {
    this.active = true;
  }

  stop(): void {
    this.active = false;
  }

  dispose(): void {
    this.active = false;
    this.unsubscribeHost?.();
    this.unsubscribeHost = undefined;
  }

  setDefaultModelPackageIds(packageIds: readonly string[]): void {
    this.defaultModelPackageIds = [...packageIds];
  }

  listDynamicCapabilities(): readonly DynamicContractSnapshot[] {
    return this.host?.listDynamicContracts("agent_capability") ?? [];
  }

  selectModel(bindings?: Partial<AgentBindings>, direct?: AgentModelAdapter) {
    const host = bindings?.host ?? this.host;
    if (!host && !direct) {
      throw new Error("ExtensionHostView or direct AgentModelAdapter is required");
    }
    return selectAgentModel(
      host
        ? {
            host,
            ...bindings,
            ...(!bindings?.modelPackageId && !bindings?.modelPackageIds && this.defaultModelPackageIds.length > 0
              ? { modelPackageIds: this.defaultModelPackageIds }
              : {})
          }
        : undefined,
      direct
    );
  }

  private mergeBindings(rawBindings?: AgentBindings): AgentBindings | undefined {
    const resolvedHost = rawBindings?.host ?? this.host;
    if (!resolvedHost) return undefined;
    const cloneWithGetters = rawBindings
      ? (Object.defineProperties({}, Object.getOwnPropertyDescriptors(rawBindings)) as AgentBindings)
      : ({ host: resolvedHost } as AgentBindings);
    cloneWithGetters.host = resolvedHost;
    if (!cloneWithGetters.idempotencyLedger) {
      cloneWithGetters.idempotencyLedger = this.idempotencyLedger;
    }
    if (!cloneWithGetters.artifactStore) {
      cloneWithGetters.artifactStore = this.artifactStore;
    }
    if (
      cloneWithGetters.maxHistoryCharsBeforeCompaction === undefined &&
      this.maxHistoryCharsBeforeCompaction !== undefined
    ) {
      cloneWithGetters.maxHistoryCharsBeforeCompaction = this.maxHistoryCharsBeforeCompaction;
    }
    if (
      !cloneWithGetters.modelPackageId &&
      !cloneWithGetters.modelPackageIds &&
      this.defaultModelPackageIds.length > 0
    ) {
      cloneWithGetters.modelPackageIds = this.defaultModelPackageIds;
    }
    return cloneWithGetters;
  }

  async runTurn(options: AgentOptions | ApprovedActionTurn): Promise<AgentRunResult> {
    if (!this.active) {
      throw new Error("AgentCore is stopped");
    }
    if ("action" in options) {
      return runAgentTurn(options);
    }
    const mergedBindings = this.mergeBindings(options.bindings);
    return runAgentTurn({
      ...options,
      ...(options.stepJournal === undefined && this.stepJournal ? { stepJournal: this.stepJournal } : {}),
      ...(mergedBindings ? { bindings: mergedBindings } : {})
    });
  }

  async resumeTurn(
    checkpoint: SuspendedTurnCheckpoint,
    decision: ApprovalResumeDecision,
    options: Omit<AgentOptions, "inputs" | "runId">
  ): Promise<AgentRunResult> {
    if (!this.active) {
      throw new Error("AgentCore is stopped");
    }
    const mergedBindings = this.mergeBindings(options.bindings);
    return resumeAgentTurn(checkpoint, decision, {
      ...options,
      ...(options.stepJournal === undefined && this.stepJournal ? { stepJournal: this.stepJournal } : {}),
      ...(mergedBindings ? { bindings: mergedBindings } : {})
    });
  }

  async embed(
    request: AgentEmbeddingRequest,
    options: { audience?: AudienceScope; packageId?: string } = {}
  ): Promise<AgentEmbeddingResult> {
    if (!this.active) throw new Error("AgentCore is stopped");
    if (!this.host) throw new Error("ExtensionHostView is required for embedding_adapter");
    const aud = options.audience ?? "only_owner";
    const candidates = sortFacetsByPriority(this.host.listFacets(agentEmbeddingAdapterFacet)).filter(
      (entry) =>
        (!options.packageId || entry.packageId === options.packageId) &&
        this.host!.allowsAudienceScope(entry.packageId, aud, entry.facetId)
    );
    const entry = candidates[0];
    if (!entry) throw new Error("No live authorized agent.embedding_adapter@1 available");
    const out = await this.host.invokeFacetAsync(entry, (adapter) => adapter.embed(request));
    if (!out) throw new Error("Embedding adapter invocation failed or was isolated");
    return out;
  }

  async transcribe(
    request: AgentTranscriptionRequest,
    options: { audience?: AudienceScope; packageId?: string } = {}
  ): Promise<AgentTranscriptionResult> {
    if (!this.active) throw new Error("AgentCore is stopped");
    if (!this.host) throw new Error("ExtensionHostView is required for transcription_adapter");
    const aud = options.audience ?? "only_owner";
    const candidates = sortFacetsByPriority(this.host.listFacets(agentTranscriptionAdapterFacet)).filter(
      (entry) =>
        (!options.packageId || entry.packageId === options.packageId) &&
        this.host!.allowsAudienceScope(entry.packageId, aud, entry.facetId)
    );
    const entry = candidates[0];
    if (!entry) throw new Error("No live authorized agent.transcription_adapter@1 available");
    const out = await this.host.invokeFacetAsync(entry, (adapter) => adapter.transcribe(request));
    if (!out) throw new Error("Transcription adapter invocation failed or was isolated");
    return out;
  }

  async *synthesizeSpeech(
    request: AgentSpeechSynthesisRequest,
    options: { audience?: AudienceScope; packageId?: string } = {}
  ): AsyncIterable<AgentSpeechChunk> {
    if (!this.active) throw new Error("AgentCore is stopped");
    if (!this.host) throw new Error("ExtensionHostView is required for speech_adapter");
    const aud = options.audience ?? "only_owner";
    const candidates = sortFacetsByPriority(this.host.listFacets(agentSpeechAdapterFacet)).filter(
      (entry) =>
        (!options.packageId || entry.packageId === options.packageId) &&
        this.host!.allowsAudienceScope(entry.packageId, aud, entry.facetId)
    );
    const entry = candidates[0];
    if (!entry) throw new Error("No live authorized agent.speech_adapter@1 available");
    const lease = this.host.leaseFacet(entry);
    try {
      const combinedSignal = AbortSignal.any([request.signal, lease.signal]);
      for await (const chunk of entry.implementation.synthesize({ ...request, signal: combinedSignal })) {
        combinedSignal.throwIfAborted();
        yield chunk;
      }
    } finally {
      lease.dispose();
    }
  }

  async preview(options: AgentOptions) {
    if (!this.active) {
      throw new Error("AgentCore is stopped");
    }
    const mergedBindings = this.mergeBindings(options.bindings);
    return this.compiler.preview({
      ...options,
      ...(mergedBindings ? { bindings: mergedBindings } : {})
    });
  }
}
