import { allowedCollections, mountedCollectionIds, profileMounts, searchKnowledge } from "./knowledge-service.js";
import { countDeliveredSources, listKnowledgeCollections, turnKnowledgeSources } from "@ai0/storage";
import {
  cognitionAttentionArbitratorFacet,
  cognitionContextContributorFacet,
  cognitionStateDynamicsFacet,
  ExtensionComposition,
  ExtensionCoreHost,
  perceptionFilterFacet,
  sortFacetsByPriority
} from "@ai0/sdk";
import { createUniversalAgent, type ComposedAgentRuntime } from "@ai0/agent-runtime";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { ConsoleLiveSnapshot } from "@ai0/console-webui";
import {
  ChannelProtocolGateway,
  DuplexPeerBus,
  PrivilegedAdminServer,
  type AdminTelemetryFrame,
  type AdminTelemetryTrack
} from "@ai0/gateway";
import { InteractionOpportunityPool, PendingExpressionDelivery } from "@ai0/expression-core";
import {
  AuthoritativeStateCoordinator,
  buildRegionBindingsFromProfile,
  ComputeQoSRouter,
  resolveSessionProfile,
  selectReadableSnapshot,
  SleepConsolidationWorker,
  toComputeRouterConfig,
  VirtualClock,
  type CoordinatorDecisionTrace as KernelTurnTrace,
  type CoordinatorStorageMutator as KernelCoordinatorStorageMutator,
  type DynamicBlackboardSlotInput,
  type KernelReadOnlyStorageView,
  type ReadOnlyCognitiveSnapshot,
  type SessionBranchRecord,
  type SessionCheckpointNode,
  type SessionGraphStoragePort,
  type TargetInstance
} from "@ai0/cognition-core";
import {
  getEffectiveModelContextWindow,
  ModelRequestJournal,
  ProviderNotConfiguredError,
  tracePreparedRequest,
  UpstreamModelClient,
  type AgentBindings,
  type AgentOptions,
  type ExecutionIdempotencyStorePort,
  type LlmProviderConfig,
  type StepJournalEntry,
  type StepJournalPort
} from "@ai0/agent-core";
import {
  ExpressionEnvelopeSchema,
  type AgentToolResult,
  type ApprovalResumeDecision,
  type AudienceScope,
  type ChannelRunStage,
  type CommunicativeIntentEnvelope,
  type DeploymentReadinessReport,
  type HostInfrastructureConfig,
  type ModelSlotBinding,
  type PolicyGateVerdict,
  type SensorModality,
  type SuspendedTurnCheckpoint,
  type VenueType
} from "@ai0/protocol";
import {
  compileStudioPrompt,
  CoordinatorStorageMutator,
  deleteExtensionRuntimeState,
  ensureOrthogonalStoresMigrated,
  findProviderReferences,
  getModelCatalogEntry,
  HardForgetEngine,
  HybridMemoryRetriever,
  initializeInstanceDirectory,
  InstanceArchiveManager,
  isTaskExecutionApproved,
  listAgentSkills,
  listHostBlueprints,
  listHostCharacterCards,
  readConsoleStudioConfig,
  readExtensionsState,
  readHostInfrastructureConfig,
  readHostOwnerClaim,
  readInstanceArchiveConfig,
  readInstanceProfileConfig,
  resolveEffectiveSourceApiKeys,
  resolveHostDefaultChatBinding,
  resolveHostInfrastructureDir,
  resolveInstanceTurnModelBinding,
  resolveRolePreset,
  writeExtensionRuntimeConfig,
  writeInstanceProfileConfig,
  type InstanceConsoleStudioConfig
} from "@ai0/storage";
import type { ArchivedDynamicContractRecord, ContractArchiveLedgerPort } from "@ai0/extension-core";
import { renderEmbodiedPresentation } from "./embodied-presentation.js";
import { decodeLorebookSimulation } from "./asset-bundler.js";
import { projectTurnTrace } from "./trace-projector.js";
import {
  buildContinuousStateSamples,
  createRealAdminHandlers,
  readRedactionLedgerCount,
  type DaemonHandlerContext,
  type DaemonMutableState
} from "./admin-handlers.js";
import {
  buildConversationsList,
  discoverInstanceDirectories,
  listAvailableAgentInstances,
  readVaultProviderKey
} from "./studio-service.js";
import { mountInstanceMemoryProvider, mountKnowledgeTaskExecutor } from "./task-executors.js";
import {
  channelInference,
  ChannelRequestPreview,
  planDialogueWindow,
  selectResponseContract,
  type DialogueSynthesisInput,
  type PromptSourcePart
} from "./channel-inference.js";
import { RuntimePluginLoader, type InstallExternalPluginInput } from "./plugin-loader.js";

export { ProviderNotConfiguredError };

export interface DefaultDaemonOptions {
  instanceDir?: string;
  instancesRoot?: string;
  ownerMasterToken?: string;
  targetInstance?: string;
  allowDeterministicSandbox?: boolean;
  capturePromptBodies?: boolean;
  dialogueModelPackageId?: string;
  llmConfig?: LlmProviderConfig;
  extraPluginDirs?: readonly string[];
  builtinPluginsDir?: string;
  userPluginsDir?: string;
}

export class InstanceNotAwakenedError extends Error {
  readonly code = "INSTANCE_NOT_AWAKENED";
  constructor() {
    super("No .agent instance has been instantiated or selected yet.");
    this.name = "InstanceNotAwakenedError";
  }
}

export interface ChannelTurnExecutionOptions {
  eventId?: string;
  signal?: AbortSignal;
  onStage?: (stage: ChannelRunStage) => void;
  onReasoning?: (delta: string | null) => void;
  deferDeliveryReceipt?: boolean;
  preview?: InstanceConsoleStudioConfig;
}

function targetInstanceOf(value = "live"): TargetInstance {
  if (value === "live" || /^sandbox:.+$/.test(value)) return value as TargetInstance;
  throw new TypeError("targetInstance must be 'live' or start with 'sandbox:'.");
}

function createCoordinatorStorage(
  getStorage: () => CoordinatorStorageMutator,
  traces: KernelTurnTrace[]
): KernelCoordinatorStorageMutator {
  return {
    runInTransaction(operation) {
      return getStorage().runInTransaction(() => operation());
    },
    reviseBeliefLineage(input) {
      return getStorage().reviseBeliefLineage(input);
    },
    latestStateRevision() {
      const db = getStorage().sqlite;
      return Number(
        db
          .prepare(
            "SELECT MAX(rev) AS n FROM (SELECT MAX(state_rev_after) AS rev FROM event_log UNION ALL SELECT MAX(state_rev) FROM cognitive_state_checkpoints)"
          )
          .get()?.n ?? 0
      );
    },
    loadCoordinatorState() {
      const cp = getStorage().getLatestCheckpoint();
      if (!cp) return undefined;
      const data = JSON.parse(cp.working_memory_json);
      if (data.format !== "ai0.coordinator.v1" && data.format !== "ai0.coordinator.v2") return undefined;
      return data.snapshot as ReadOnlyCognitiveSnapshot;
    },
    checkpointCoordinatorState(snapshot) {
      const eventId = snapshot.D1_WORKING_TURN.recent_turns.at(-1)?.event_id.replace(/:w1$/, "") ?? "";
      getStorage().saveCheckpoint({
        state_rev: snapshot.state_rev,
        virtual_ts_ms: getStorage().getEventById(eventId)?.virtual_ts_ms ?? 0,
        caused_by_event_id: eventId,
        continuous_states_json: JSON.stringify(snapshot.D2_CONTINUOUS_STATES.values),
        state_attributions_json: JSON.stringify(snapshot.D2_CONTINUOUS_STATES.attributions),
        relationship_json: "{}",
        user_model_json: "{}",
        working_memory_json: JSON.stringify({ format: "ai0.coordinator.v2", snapshot }),
        hibernation_intervals_json: "[]"
      });
    },
    applyMemoryProjection(proposal) {
      if (!proposal.source_event_ids.length || typeof proposal.content_text !== "string") return;
      const event = getStorage().getEventById(proposal.source_event_ids[0]!);
      if (!event || event.redacted_at_ts_ms !== null) return;
      const firsthand = proposal.epistemic_type === "observed_firsthand";
      const id = (firsthand ? "mem_consolidated_" : "mem_reported_") + event.event_id;
      if (getStorage().sqlite.prepare("SELECT 1 FROM memories WHERE memory_id=?").get(id)) return;
      getStorage().insertMemoryWithLineage(
        {
          memory_id: id,
          memory_tier: "episodic_experience",
          epistemic_type: firsthand ? "observed_firsthand" : "reported_hearsay",
          attributed_principal: event.principal_id,
          visibility_scope: event.audience_scope,
          taint_level: firsthand && event.principal_trust === "owner_verified" ? "trusted_owner" : "untrusted_external",
          content_text: proposal.content_text,
          created_virtual_ts: event.virtual_ts_ms,
          last_recalled_ts: event.virtual_ts_ms,
          valid_from_virtual_ts: event.virtual_ts_ms,
          created_at_rev: event.state_rev_after
        },
        proposal.source_event_ids.map((parent_id) => ({
          parent_type: "event",
          parent_id,
          relation_type: "derived_from"
        }))
      );
    },
    getEventById(eventId) {
      const event = getStorage().getEventById(eventId);
      return (
        event && {
          event_id: event.event_id,
          redacted_at_ts_ms: event.redacted_at_ts_ms,
          principal_trust: event.principal_trust,
          event_type: event.event_category,
          virtual_ts_ms: event.virtual_ts_ms,
          payload: { summary_text: event.summary_text }
        }
      );
    },
    saveTurnDecisionTrace(trace) {
      traces.push(trace);
    }
  };
}

function createReadOnlyView(getStorage: () => CoordinatorStorageMutator): KernelReadOnlyStorageView {
  const record = (value: object): Readonly<Record<string, unknown>> => Object.fromEntries(Object.entries(value));
  return {
    listEvents: (query) =>
      query?.archived === false
        ? getStorage()
            .sqlite.prepare(
              "SELECT e.* FROM event_log e WHERE event_category='perception_committed' AND redacted_at_ts_ms IS NULL AND NOT EXISTS (SELECT 1 FROM memories WHERE memory_id='mem_consolidated_' || e.event_id) ORDER BY event_seq"
            )
            .all()
        : getStorage()
            .listEvents()
            .filter((event) => event.redacted_at_ts_ms === null)
            .map(record),
    getEventById: (eventId) => {
      const event = getStorage().getEventById(eventId);
      return event ? record(event) : undefined;
    }
  };
}

function createContractArchiveLedger(
  getStorage: () => CoordinatorStorageMutator,
  clock: VirtualClock
): ContractArchiveLedgerPort {
  const rowToRecord = (
    row: NonNullable<ReturnType<CoordinatorStorageMutator["getArchivedDynamicContractRecord"]>>
  ): ArchivedDynamicContractRecord => {
    const dotIdx = row.contract_id.lastIndexOf(".");
    const namespace = dotIdx > 0 ? row.contract_id.slice(0, dotIdx) : "default";
    const name = dotIdx > 0 ? row.contract_id.slice(dotIdx + 1) : row.contract_id;
    const jsonSchema = JSON.parse(row.json_schema) as Record<string, unknown>;
    return {
      id: row.contract_key,
      kind: row.plane as ArchivedDynamicContractRecord["kind"],
      namespace,
      name,
      version: row.version,
      tier: "emergent_custom",
      ...(row.description ? { description: row.description } : {}),
      jsonSchema,
      schemaFingerprint: createHash("sha256").update(row.json_schema).digest("hex").slice(0, 16),
      originPackageId: row.origin_package_id
    };
  };
  return {
    saveContract(record: ArchivedDynamicContractRecord) {
      getStorage().archiveDynamicContractRecord({
        contract_key: record.id,
        plane: record.kind,
        contract_id: `${record.namespace}.${record.name}`,
        version: record.version,
        origin_package_id: record.originPackageId,
        description: record.description ?? null,
        json_schema: JSON.stringify(record.jsonSchema),
        archived_at_ms: clock.nowMs()
      });
    },
    getArchivedContract(id) {
      const row = getStorage().getArchivedDynamicContractRecord(id);
      return row ? rowToRecord(row) : undefined;
    },
    listArchivedContracts(kind) {
      const all = getStorage().listArchivedDynamicContractRecords().map(rowToRecord);
      return kind ? all.filter((item) => item.kind === kind) : all;
    }
  };
}

function createSessionGraphStorage(getStorage: () => CoordinatorStorageMutator): SessionGraphStoragePort {
  return {
    saveSession(session: SessionBranchRecord) {
      getStorage().saveSessionRecord({
        session_id: session.sessionId,
        title: session.title,
        channel_id: session.channelId,
        audience_scope: session.audienceScope,
        parent_session_id: session.parentSessionId,
        forked_from_checkpoint: session.forkedFromCheckpointId,
        head_checkpoint_id: session.headCheckpointId,
        created_at_ms: session.createdAtMs,
        updated_at_ms: session.updatedAtMs,
        status: session.status,
        preempted_goals_json: JSON.stringify(session.preemptedGoalStack)
      });
    },
    getSession(sessionId: string) {
      const row = getStorage().getSessionRecord(sessionId);
      if (!row) return undefined;
      return {
        sessionId: row.session_id,
        title: row.title,
        channelId: row.channel_id,
        audienceScope: row.audience_scope,
        parentSessionId: row.parent_session_id ?? null,
        forkedFromCheckpointId: row.forked_from_checkpoint ?? null,
        headCheckpointId: row.head_checkpoint_id ?? null,
        createdAtMs: row.created_at_ms,
        updatedAtMs: row.updated_at_ms,
        status: row.status,
        preemptedGoalStack: JSON.parse(row.preempted_goals_json)
      };
    },
    listSessions() {
      return getStorage()
        .listSessionRecords()
        .map((row) => ({
          sessionId: row.session_id,
          title: row.title,
          channelId: row.channel_id,
          audienceScope: row.audience_scope,
          parentSessionId: row.parent_session_id ?? null,
          forkedFromCheckpointId: row.forked_from_checkpoint ?? null,
          headCheckpointId: row.head_checkpoint_id ?? null,
          createdAtMs: row.created_at_ms,
          updatedAtMs: row.updated_at_ms,
          status: row.status,
          preemptedGoalStack: JSON.parse(row.preempted_goals_json)
        }));
    },
    saveCheckpoint(node: SessionCheckpointNode) {
      getStorage().saveSessionCheckpointRecord({
        checkpoint_id: node.checkpointId,
        session_id: node.sessionId,
        parent_checkpoint_id: node.parentCheckpointId,
        turn_index: node.turnIndex,
        state_rev: node.stateRev,
        created_at_ms: node.createdAtMs,
        user_text: node.userText ?? null,
        assistant_text: node.assistantText ?? null,
        rounds_json: JSON.stringify(node.rounds),
        provenance_json: JSON.stringify(node.contextProvenance ?? null),
        taint_watermark: node.taintWatermark,
        metadata_json: JSON.stringify(node.metadata ?? {})
      });
    },
    getCheckpoint(checkpointId: string) {
      const row = getStorage().getSessionCheckpointRecord(checkpointId);
      if (!row) return undefined;
      return {
        checkpointId: row.checkpoint_id,
        sessionId: row.session_id,
        parentCheckpointId: row.parent_checkpoint_id ?? null,
        turnIndex: row.turn_index,
        stateRev: row.state_rev,
        createdAtMs: row.created_at_ms,
        ...(row.user_text !== null ? { userText: row.user_text } : {}),
        ...(row.assistant_text !== null ? { assistantText: row.assistant_text } : {}),
        rounds: JSON.parse(row.rounds_json),
        ...(row.provenance_json ? { contextProvenance: JSON.parse(row.provenance_json) ?? undefined } : {}),
        taintWatermark: row.taint_watermark,
        ...(row.metadata_json ? { metadata: JSON.parse(row.metadata_json) } : {})
      };
    },
    listCheckpointsForSession(sessionId: string) {
      return getStorage()
        .listSessionCheckpointRecords(sessionId)
        .map((row) => ({
          checkpointId: row.checkpoint_id,
          sessionId: row.session_id,
          parentCheckpointId: row.parent_checkpoint_id ?? null,
          turnIndex: row.turn_index,
          stateRev: row.state_rev,
          createdAtMs: row.created_at_ms,
          ...(row.user_text !== null ? { userText: row.user_text } : {}),
          ...(row.assistant_text !== null ? { assistantText: row.assistant_text } : {}),
          rounds: JSON.parse(row.rounds_json),
          ...(row.provenance_json ? { contextProvenance: JSON.parse(row.provenance_json) ?? undefined } : {}),
          taintWatermark: row.taint_watermark,
          ...(row.metadata_json ? { metadata: JSON.parse(row.metadata_json) } : {})
        }));
    }
  };
}

function createStepJournalStorage(
  getStorage: () => CoordinatorStorageMutator,
  clock: VirtualClock
): StepJournalPort {
  return {
    appendStep(entry: StepJournalEntry) {
      getStorage().appendStepJournalRecord({
        run_id: entry.runId,
        step_index: entry.step,
        canonical_round_json: JSON.stringify(entry.canonicalRound),
        projected_round_json: JSON.stringify(entry.projectedRound),
        manifest_json: JSON.stringify(entry.manifest),
        created_virtual_ts: clock.nowMs()
      });
    },
    loadSteps(runId: string) {
      return getStorage()
        .listStepJournalRecords(runId)
        .map((row) => ({
          runId: row.run_id,
          step: row.step_index,
          canonicalRound: JSON.parse(row.canonical_round_json),
          projectedRound: JSON.parse(row.projected_round_json),
          manifest: JSON.parse(row.manifest_json)
        }));
    },
    saveSuspendedCheckpoint(checkpoint) {
      getStorage().saveSuspendedTurnCheckpointJson(
        checkpoint.checkpointId,
        checkpoint.runId,
        JSON.stringify(checkpoint),
        clock.nowMs()
      );
    },
    loadSuspendedCheckpoint(checkpointId: string) {
      const json = getStorage().getSuspendedTurnCheckpointJson(checkpointId);
      return json ? (JSON.parse(json) as SuspendedTurnCheckpoint) : undefined;
    },
    deleteSuspendedCheckpoint(checkpointId: string) {
      getStorage().deleteSuspendedTurnCheckpointJson(checkpointId);
    }
  };
}

function createIdempotencyStore(
  getStorage: () => CoordinatorStorageMutator,
  clock: VirtualClock
): ExecutionIdempotencyStorePort {
  return {
    get(key) {
      const row = getStorage().getToolExecutionIdempotency(key);
      if (!row) return undefined;
      return {
        idempotencyKey: row.idempotency_key,
        scopeId: row.scope_id,
        stepIndex: row.recorded_at_step,
        callOrdinal: 0,
        toolName: row.tool_name,
        inputHash: row.input_hash,
        result: JSON.parse(row.result_json) as AgentToolResult,
        recordedAtStep: row.recorded_at_step
      };
    },
    set(entry) {
      getStorage().saveToolExecutionIdempotency({
        idempotency_key: entry.idempotencyKey,
        scope_id: entry.scopeId,
        tool_name: entry.toolName,
        input_hash: entry.inputHash,
        result_json: JSON.stringify(entry.result),
        recorded_at_step: entry.recordedAtStep,
        created_virtual_ts: clock.nowMs()
      });
    },
    listByScope(scopeId) {
      return getStorage()
        .listToolExecutionIdempotencyByScope(scopeId)
        .map((row) => ({
          idempotencyKey: row.idempotency_key,
          scopeId: row.scope_id,
          stepIndex: row.recorded_at_step,
          callOrdinal: 0,
          toolName: row.tool_name,
          inputHash: row.input_hash,
          result: JSON.parse(row.result_json) as AgentToolResult,
          recordedAtStep: row.recorded_at_step
        }));
    }
  };
}

function resolveProviderConfig(
  infrastructure: HostInfrastructureConfig,
  routedBinding: ModelSlotBinding | undefined,
  hostDir: string,
  instanceDir?: string,
  sessionId?: string
): LlmProviderConfig | undefined {
  const matchedModel =
    routedBinding &&
    ((routedBinding.modelInstanceId
      ? infrastructure.modelInstances.find((m) => m.id === routedBinding.modelInstanceId)
      : undefined) ??
      infrastructure.modelInstances.find(
        (m) => m.sourceId === routedBinding.providerId && m.modelId === routedBinding.modelId
      ));
  const routedSource =
    routedBinding &&
    (infrastructure.providerSources.find((s) => s.id === (matchedModel?.sourceId ?? routedBinding.providerId)) ??
      infrastructure.providerSources.find((s) => routedBinding.providerId.startsWith(`${s.id}__`)));
  const resolvedKeys = routedSource ? resolveEffectiveSourceApiKeys(hostDir, routedSource) : [];
  const fallbackLegacyKey =
    instanceDir && routedSource && routedSource.apiKeys.length === 0 && resolvedKeys.length === 0
      ? readVaultProviderKey(instanceDir, routedSource.id)
      : undefined;
  const effectiveApiKeys = resolvedKeys.length > 0 ? resolvedKeys : fallbackLegacyKey ? [fallbackLegacyKey] : [];
  const isOllama = routedSource?.adapterType === "ollama";
  const modelId = routedBinding?.modelId || matchedModel?.modelId;
  const settingsModel =
    matchedModel?.modelId === modelId
      ? matchedModel
      : infrastructure.modelInstances.find((model) => model.sourceId === routedSource?.id && model.modelId === modelId);
  const keylessEndpoint =
    isOllama ||
    (routedSource?.adapterType === "custom_http" &&
      settingsModel?.health.status === "ready" &&
      Boolean(routedSource.baseUrl.trim()));
  const discoveredModel = routedSource && modelId ? getModelCatalogEntry(routedSource, modelId, settingsModel) : undefined;
  return routedSource?.enabled && (settingsModel?.enabled ?? true) && (effectiveApiKeys.length > 0 || keylessEndpoint)
    ? {
        provider:
          routedSource.adapterType === "anthropic"
            ? "anthropic"
            : isOllama
              ? "ollama"
              : "openai-compatible",
        adapterType: routedSource.adapterType,
        sourceId: routedSource.id,
        baseUrl: routedSource.baseUrl,
        apiKey: effectiveApiKeys[0],
        apiKeys: effectiveApiKeys,
        keyRotationStrategy: routedSource.keyRotationStrategy,
        customHeaders: routedSource.customHeaders,
        timeoutMs: routedSource.timeoutMs,
        temperature: settingsModel?.defaultTemperature,
        maxTokens: settingsModel?.defaultMaxTokens,
        contextWindow: discoveredModel?.contextWindow ?? settingsModel?.contextWindow,
        contextWindowOverride: settingsModel?.contextWindowOverride,
        useCatalogContextWindow: settingsModel?.useCatalogContextWindow,
        useCatalogMaxOutputTokens: settingsModel?.useCatalogMaxOutputTokens,
        reasoningEffort: settingsModel?.reasoningEffort,
        model: modelId,
        discoveredModel,
        sessionId: routedSource.adapterType === "opencode_go" ? sessionId : undefined
      }
    : undefined;
}

export class Ai0DaemonRuntime {
  readonly channelUpstream: UpstreamModelClient;
  private readonly attention = new Map<string, { channelId: string | null; switchedAt: number }>();
  private readonly revoked = new Map<string, AbortController>();
  private readonly capabilityTimer: ReturnType<typeof setInterval>;
  private lastIntentEventId = new Map<string, string>();
  private archiveLifetime = new AbortController();

  constructor(
    private activeInstanceDir: string,
    readonly instancesRoot: string,
    readonly hostDir: string,
    private activeInstanceReady: boolean,
    private readonly hasExplicitLlmConfig: boolean,
    private readonly allowDeterministicSandbox: boolean,
    readonly ownerMasterToken: string,
    private liveStorage: CoordinatorStorageMutator,
    readonly sandboxStorage: CoordinatorStorageMutator,
    readonly sandboxDir: string,
    private archiveManager: InstanceArchiveManager,
    private liveRetriever: HybridMemoryRetriever,
    private readonly sandboxRetriever: HybridMemoryRetriever,
    private liveHardForget: HardForgetEngine,
    readonly virtualClock: VirtualClock,
    readonly sandboxClock: VirtualClock,
    readonly liveAgent: ComposedAgentRuntime,
    readonly sandboxAgent: ComposedAgentRuntime,
    readonly consolidationWorker: SleepConsolidationWorker,
    readonly computeRouter: ComputeQoSRouter,
    readonly extensionHost: ExtensionCoreHost,
    readonly sandboxExtensionHost: ExtensionCoreHost,
    readonly channelGateway: ChannelProtocolGateway,
    readonly duplexPeerBus: DuplexPeerBus,
    readonly adminServer: PrivilegedAdminServer,
    readonly coordinatorTraces: KernelTurnTrace[],
    readonly mutableState: DaemonMutableState,
    readonly pluginLoader: RuntimePluginLoader,
    private readonly compositions: ExtensionComposition[],
    readonly bundledSkillsDir: string,
    readonly modelRequests: Record<"live" | "sandbox", ModelRequestJournal>,
    private readonly hostModelConfig?: LlmProviderConfig,
    private readonly dialogueModelPackageId?: string
  ) {
    this.channelUpstream = new UpstreamModelClient(hostModelConfig);
    this.capabilityTimer = setInterval(() => {
      void this.refreshCapabilities().catch((error) =>
        this.adminServer.broadcastTelemetry(
          "[SYS]",
          { action: "capability_refresh_failed", error: String(error) },
          "live",
          Date.now()
        )
      );
    }, 2000);
    this.capabilityTimer.unref();
  }

  get instanceDir(): string {
    return this.activeInstanceDir;
  }
  get archiveSignal(): AbortSignal {
    return this.archiveLifetime.signal;
  }
  get hasActiveInstance(): boolean {
    return this.activeInstanceReady;
  }
  get instanceArchiveManager(): InstanceArchiveManager {
    return this.archiveManager;
  }
  get coordinator(): AuthoritativeStateCoordinator {
    return this.liveAgent.coordinator;
  }
  get sandboxCoordinator(): AuthoritativeStateCoordinator {
    return this.sandboxAgent.coordinator;
  }
  get storage(): CoordinatorStorageMutator {
    return this.liveStorage;
  }
  get hybridMemoryRetriever(): HybridMemoryRetriever {
    return this.liveRetriever;
  }
  get hardForgetEngine(): HardForgetEngine {
    return this.liveHardForget;
  }

  getContinuousStates(mode: "live" | "sandbox" = "live"): Record<string, number> {
    return (mode === "live" ? this.coordinator : this.sandboxCoordinator).getSnapshot().D2_CONTINUOUS_STATES.values;
  }

  generation(id: string, mode: "live" | "sandbox" = "live") {
    return this.pluginLoader.generation(mode === "live" ? this.extensionHost : this.sandboxExtensionHost, id);
  }

  private revoke(id: string, mode: "live" | "sandbox") {
    const key = JSON.stringify([id, mode]);
    this.revoked.get(key)?.abort();
    this.revoked.delete(key);
    this.channelGateway.disconnectPlugin(id, mode);
  }

  pluginSignal(pluginId: string, mode: "live" | "sandbox"): AbortSignal {
    const id = JSON.stringify([pluginId, mode]);
    let controller = this.revoked.get(id);
    if (!controller) {
      controller = new AbortController();
      this.revoked.set(id, controller);
    }
    return controller.signal;
  }

  listAgentInstances() {
    return listAvailableAgentInstances(this.instancesRoot, false).map((instance) => ({
      ...instance,
      active: this.activeInstanceReady && instance.path === this.activeInstanceDir
    }));
  }

  activateInstanceDirectory(nextInstanceDir: string): void {
    if (this.mutableState.rollbackInProgress) throw new Error("SNAPSHOT_ROLLBACK_IN_PROGRESS");
    if (this.activeInstanceReady && resolve(nextInstanceDir) === this.activeInstanceDir) return;
    const layout = initializeInstanceDirectory(nextInstanceDir);
    const studio = readConsoleStudioConfig(layout.rootPath);
    const { instanceProfiles } = ensureOrthogonalStoresMigrated(layout.rootPath, this.hostDir);
    const profile =
      instanceProfiles.profiles.find((item) => item.id === instanceProfiles.defaultProfileId) ??
      instanceProfiles.profiles[0]!;
    const nextManager = new InstanceArchiveManager(layout.rootPath);
    const nextStorage = new CoordinatorStorageMutator(layout.instanceCoreDatabasePath);
    const previousStorage = this.liveStorage;
    try {
      this.replaceLiveStorage(nextStorage);
    } catch (error) {
      nextStorage.close();
      this.replaceLiveStorage(previousStorage);
      throw error;
    }
    this.archiveLifetime.abort();
    this.archiveLifetime = new AbortController();
    this.channelGateway.disconnectTarget("live");
    for (const controller of this.revoked.values()) controller.abort();
    this.revoked.clear();
    previousStorage.close();
    this.activeInstanceDir = layout.rootPath;
    this.activeInstanceReady = true;
    this.archiveManager = nextManager;
    this.lastIntentEventId.clear();
    this.coordinatorTraces.length = 0;
    this.mutableState.telemetryFrames.length = 0;
    this.mutableState.debounceWindowMs = profile.conversationGate.debounceMs;
    this.mutableState.scheduleAnchors = studio.agentStudio.scheduleAnchors;
    this.computeRouter.updateRegions(toComputeRouterConfig(buildRegionBindingsFromProfile(profile)));
    this.pluginLoader.setInstanceDirectory(layout.rootPath);
    void this.refreshCapabilities().catch((error) =>
      this.adminServer.broadcastTelemetry(
        "[SYS]",
        { action: "capability_refresh_failed", error: String(error) },
        "live"
      )
    );
  }

  computeReadiness(): DeploymentReadinessReport {
    const claim = readHostOwnerClaim(this.hostDir);
    const infrastructure = readHostInfrastructureConfig(this.hostDir);
    const hostDefaultChat = resolveHostDefaultChatBinding(infrastructure);
    const providerReady = Boolean(hostDefaultChat || this.hasExplicitLlmConfig || this.allowDeterministicSandbox);
    const instanceReady = this.hasActiveInstance;
    const manifest = instanceReady ? readInstanceArchiveConfig(this.instanceDir).manifest : undefined;
    const bindingValid = manifest
      ? Boolean(
          resolveInstanceTurnModelBinding(manifest, readInstanceProfileConfig(this.instanceDir), infrastructure)
            .consciousness ||
            this.hasExplicitLlmConfig ||
            this.allowDeterministicSandbox
        )
      : false;
    const liveConnections = this.channelGateway.listConnections("live");
    const prerequisites = [
      { met: claim.claimed, name: "host_owner_claim", stage: "L0_UNCLAIMED" },
      { met: providerReady, name: "verified_chat_provider", stage: "L1_CLAIMED_NO_PROVIDER" },
      { met: instanceReady, name: "active_agent_instance", stage: "L2_PROVIDER_READY_NO_INSTANCE" },
      { met: bindingValid, name: "instance_model_binding", stage: "L3_INSTANCE_CONFIG_NEEDED" },
      { met: liveConnections.length > 0, name: "connected_compliant_channel", stage: "L4_INSTANCE_NO_CHANNEL" }
    ] as const;
    const missing = prerequisites.filter((item) => !item.met);
    const stage = missing[0]?.stage ?? "L5_LIVE_READY";
    return {
      ready: stage === "L5_LIVE_READY",
      stage,
      missing_prerequisites: missing.map((item) => item.name),
      checks: {
        hostClaimed: claim.claimed,
        deploymentMode: claim.deploymentMode,
        providerReady,
        defaultChatModel: hostDefaultChat?.modelId ?? null,
        instanceReady,
        activeInstanceId: manifest?.instance_id ?? null,
        bindingValid,
        activeChannelConnections: liveConnections.length,
        hostBlueprintsCount: listHostBlueprints(this.hostDir).length,
        hostCardsCount: listHostCharacterCards(this.hostDir).length
      }
    };
  }

  private pendingRefresh?: Promise<void>;
  private refreshingInstanceDir?: string;
  async refreshCapabilities(changed = false): Promise<void> {
    if (this.pendingRefresh) {
      if (!changed && this.refreshingInstanceDir === this.instanceDir) return this.pendingRefresh;
      await this.pendingRefresh;
      return this.refreshCapabilities(true);
    }
    this.refreshingInstanceDir = this.instanceDir;
    const before = this.pluginLoader.listPlugins();
    const revision = this.pluginLoader.revision;
    const config = readConsoleStudioConfig(this.instanceDir);
    const persistedExtState = readExtensionsState(this.instanceDir);
    const overrides = new Map<string, boolean>(config.ecosystem.plugins.map((item) => [item.id, item.enabled]));
    for (const [extId, entry] of Object.entries(persistedExtState.extensions)) {
      if (typeof entry.enabled === "boolean") overrides.set(extId, entry.enabled);
      if (entry.config_values && Object.keys(entry.config_values).length > 0) {
        this.pluginLoader.seedPersistedConfig(this.extensionHost, extId, entry.config_values);
        this.pluginLoader.seedPersistedConfig(this.sandboxExtensionHost, extId, entry.config_values);
      }
    }
    this.pluginLoader.reload(overrides, {
      servers: readHostInfrastructureConfig(this.hostDir).mcpServers,
      skills: listAgentSkills(this.instanceDir, this.bundledSkillsDir),
      grants: Object.fromEntries(
        Object.entries(persistedExtState.extensions).map(([id, item]) => [id, item.permission_overrides])
      )
    });
    for (const prior of before) {
      if (prior.generation !== this.pluginLoader.getPlugin(prior.manifest.extension_id)?.generation) {
        this.revoke(prior.manifest.extension_id, "live");
        this.revoke(prior.manifest.extension_id, "sandbox");
      }
    }
    this.pendingRefresh = Promise.all([
      this.pluginLoader.mountIntoHost(this.extensionHost, this.compositions[0]!, {
        admitObservation: (evidence) => {
          this.liveAgent.sensoryCoverage.upsert({
            channel_id: "mcp",
            modality: "text",
            source_key: `${evidence.source}:${evidence.sourceKey}`,
            coverage: "ambient_peripheral",
            summary_text: evidence.content,
            frame_span_ms: 0,
            freshness_ttl_ms: 120_000,
            audience_scope: evidence.audience,
            updated_at_virtual_ts: this.virtualClock.nowMs(),
            competing_hypotheses: [],
            authorized: true
          });
        }
      }),
      this.pluginLoader.mountIntoHost(this.sandboxExtensionHost, this.compositions[1]!, { allowMcp: false })
    ])
      .then(() => {
        if (revision !== this.pluginLoader.revision) {
          this.adminServer.broadcastTelemetry(
            "[SYS]",
            { action: "capabilities_changed", revision: this.pluginLoader.revision },
            "live",
            Date.now()
          );
        }
      })
      .finally(() => {
        this.pendingRefresh = undefined;
      });
    return this.pendingRefresh;
  }

  async reloadExtension(
    id: string,
    mode: "live" | "sandbox",
    config: Readonly<Record<string, unknown>>,
    expected?: number
  ) {
    await this.refreshCapabilities();
    const host = mode === "live" ? this.extensionHost : this.sandboxExtensionHost;
    const rev = this.pluginLoader.configure(host, id, config, expected);
    if (mode === "live") {
      const plugin = this.pluginLoader.getPlugin(id);
      writeExtensionRuntimeConfig(this.instanceDir, id, { ...config }, {
        carrier_kind: plugin?.manifest.carrier_kind,
        facets: plugin?.manifest.facets,
        enabled: plugin?.enabled ?? true,
        permissions: plugin?.manifest.permissions
      });
    }
    this.revoke(id, mode);
    await this.refreshCapabilities();
    const error = this.pluginLoader.activationError(host, id);
    if (error) throw new Error(error);
    this.adminServer.broadcastTelemetry(
      "[SYS]",
      { action: "capabilities_changed", revision: this.pluginLoader.revision },
      mode === "live" ? "live" : "sandbox:console"
    );
    return rev;
  }

  async reloadSingleExtension(id: string, mode: "live" | "sandbox") {
    this.pluginLoader.forceReload(id);
    this.revoke(id, mode);
    await this.refreshCapabilities();
    const host = mode === "live" ? this.extensionHost : this.sandboxExtensionHost;
    const rev = this.pluginLoader.getPluginConfig(host, id).rev;
    return { rev, generation: this.generation(id, mode) };
  }

  async reloadAllExtensions() {
    this.pluginLoader.forceReload();
    for (const plugin of this.pluginLoader.listPlugins()) {
      this.revoke(plugin.manifest.extension_id, "live");
      this.revoke(plugin.manifest.extension_id, "sandbox");
    }
    await this.refreshCapabilities();
    return { count: this.pluginLoader.listPlugins().length, revision: this.pluginLoader.revision };
  }

  async installExternalExtension(input: InstallExternalPluginInput) {
    const installed = await this.pluginLoader.installExternalPlugin(input);
    await this.refreshCapabilities();
    this.adminServer.broadcastTelemetry(
      "[SYS]",
      { action: "extension_installed", extensionId: installed.manifest.extension_id },
      "live"
    );
    return installed;
  }

  async uninstallExternalExtension(id: string, keepConfig: boolean) {
    this.revoke(id, "live");
    this.revoke(id, "sandbox");
    this.pluginLoader.uninstallExternalPlugin(id);
    if (!keepConfig) {
      deleteExtensionRuntimeState(this.instanceDir, id);
    }
    await this.refreshCapabilities();
  }

  fallbackChannelId(): string {
    return "channel.default";
  }

  replaceLiveStorage(nextStorage: CoordinatorStorageMutator): void {
    this.modelRequests.live.clear();
    this.modelRequests.sandbox.clear();
    this.liveStorage = nextStorage;
    this.liveRetriever = new HybridMemoryRetriever(nextStorage);
    this.liveHardForget = new HardForgetEngine(nextStorage.sqlite);
    this.coordinator.restoreCheckpoint();
    this.coordinator.reconcileInterruptedWorkOnRestore();
    this.liveAgent.taskWorker.hydrateFromCoordinator();
  }

  async runAgent(
    input: Omit<AgentOptions, "bindings" | "adapter" | "model" | "executeTool"> & {
      bindings?: Omit<AgentBindings, "host">;
      mode?: "live" | "sandbox";
    }
  ) {
    const { mode = "live", bindings, onStep, ...options } = input;
    const agent = mode === "live" ? this.liveAgent : this.sandboxAgent;
    const trace = this.modelRequests[mode].lease();
    const signal = AbortSignal.any([options.signal, this.archiveLifetime.signal]);
    let adapter;
    if (!bindings?.modelPackageId) {
      const infrastructure = readHostInfrastructureConfig(this.hostDir);
      const config =
        resolveProviderConfig(infrastructure, resolveHostDefaultChatBinding(infrastructure), this.hostDir) ??
        this.hostModelConfig;
      if (!config?.model) throw new ProviderNotConfiguredError();
      adapter = new UpstreamModelClient(config).asModelAdapter(config.model, trace);
    }
    const scoped = await agent.runScopedTurn({
      runId: options.runId,
      inputs: options.inputs,
      projections: options.projections,
      signal,
      adapter,
      modelId: options.modelId,
      modelPackageId: bindings?.modelPackageId,
      manualPackageIds: bindings?.manualPackageIds,
      audienceScope: bindings?.audience,
      taintLevel: bindings?.initialTaint,
      allowsTool: bindings?.allowsTool,
      checkToolApproval: bindings?.checkToolApproval,
      profile: options.profile,
      maxSteps: options.maxSteps,
      onDelta: options.onDelta,
      onReasoningDelta: options.onReasoningDelta,
      onLifecycleEvent: options.onLifecycleEvent,
      wrapFetch: (request, provider, send) => tracePreparedRequest(trace, request, provider, send),
      onStep(manifest) {
        trace({ stepId: manifest.stepId, assembly: manifest, attempts: [], model: manifest.model.id }, [], manifest.model.id);
        onStep?.(manifest);
      }
    });
    return scoped.action!;
  }

  async resumeChannelApproval(
    checkpointId: string,
    decision: ApprovalResumeDecision,
    mode: "live" | "sandbox" = "live",
    signal?: AbortSignal
  ) {
    const agent = mode === "live" ? this.liveAgent : this.sandboxAgent;
    const combinedSignal = signal
      ? AbortSignal.any([signal, this.archiveLifetime.signal])
      : this.archiveLifetime.signal;
    return agent.resumeSuspendedTurn(checkpointId, decision, combinedSignal);
  }

  async previewChannelRequest(
    input: Parameters<Ai0DaemonRuntime["handleChannelTurn"]>[0],
    config: InstanceConsoleStudioConfig
  ) {
    try {
      await this.handleChannelTurn(input, { preview: config, eventId: "preview" });
    } catch (error) {
      if (error instanceof ChannelRequestPreview) {
        const promptText = error.request.messages.map((message) => JSON.stringify(message)).join("\n");
        return {
          ...error.request,
          promptText,
          totalTokens: Math.ceil(promptText.length / 2.5),
          maxTokens: config.agentStudio.maxBlackboardTokens,
          bricks: error.request.manifest.fragments.map((part) => ({
            id: part.id,
            title: part.source,
            icon: "",
            tokens: Math.ceil(part.chars / 2.5),
            maxTokens: config.agentStudio.maxBlackboardTokens,
            included: part.messageIndex !== undefined,
            reason: part.reason,
            rendered: part.messageIndex === undefined ? "" : JSON.stringify(error.request.messages[part.messageIndex])
          }))
        };
      }
      throw error;
    }
    throw new Error("No model request for this input");
  }

  async handleChannelTurn(
    input: {
      principalId?: string;
      thread?: string;
      channel_id?: string;
      text: string;
      venue_type?: VenueType;
      audience_scope?: AudienceScope;
      modality?: SensorModality;
      mode?: "live" | "sandbox";
    },
    options: ChannelTurnExecutionOptions = {}
  ) {
    const isSandbox = input.mode === "sandbox";
    const modeKey = isSandbox ? "sandbox" : "live";
    const traceLease = this.modelRequests[modeKey].lease();
    if (!options.preview && !isSandbox && !this.hasActiveInstance) throw new InstanceNotAwakenedError();
    const signal = options.signal
      ? AbortSignal.any([options.signal, this.archiveLifetime.signal])
      : this.archiveLifetime.signal;
    signal.throwIfAborted();

    const storage = isSandbox ? this.sandboxStorage : this.liveStorage;
    const retriever = isSandbox ? this.sandboxRetriever : this.liveRetriever;
    const clock = isSandbox ? this.sandboxClock : this.virtualClock;
    const agent = isSandbox ? this.sandboxAgent : this.liveAgent;
    const coordinator = agent.coordinator;
    const host = isSandbox ? this.sandboxExtensionHost : this.extensionHost;
    const target: "live" | `sandbox:${string}` = isSandbox ? "sandbox:console" : "live";

    const channelId = input.channel_id?.trim() || this.fallbackChannelId();
    const venue: VenueType = input.venue_type ?? "private_1on1";
    const requestedCeiling: AudienceScope =
      input.audience_scope ?? (venue === "public_livestream" ? "public_all" : "only_owner");
    const principal = input.principalId === "owner:local" ? "owner_verified" : "stranger";
    const modality: SensorModality = input.modality ?? "text";
    const nowMs = clock.nowMs();
    const eventId = options.eventId ?? "evt_channel_" + randomUUID();

    // Orthogonal UMO -> Profile -> Provider resolution
    const { infrastructure, instanceProfiles } = ensureOrthogonalStoresMigrated(this.instanceDir, this.hostDir);
    const sessionKey = input.thread ?? input.principalId ?? "owner:local";
    const resolved = resolveSessionProfile({
      channelId,
      venueType: venue,
      sessionKey,
      maxAudienceCeiling: requestedCeiling,
      config: instanceProfiles
    });
    const audience: AudienceScope = resolved.route.effectiveAudienceScope;
    const archiveConfig = readInstanceArchiveConfig(this.instanceDir);
    const { manifest } = archiveConfig;
    const archiveBinding = resolveInstanceTurnModelBinding(manifest, instanceProfiles, infrastructure).consciousness;
    const explicitArchiveOverride =
      manifest.module_overrides?.consciousness?.mode === "Override" ||
      manifest.capability_slot_overrides?.reasoning?.mode === "Override";
    const profilePrimaryReady = Boolean(
      resolveProviderConfig(infrastructure, resolved.route.primaryChat, this.hostDir, this.instanceDir)
    );
    const routedBinding = explicitArchiveOverride
      ? archiveBinding
      : profilePrimaryReady
        ? resolved.route.primaryChat
        : (archiveBinding ?? resolved.route.primaryChat);

    if (!options.preview) {
      storage.appendEvent({
        event_id: eventId,
        wall_ts_ms: Date.now(),
        virtual_ts_ms: nowMs,
        source_channel_id: channelId,
        principal_id: input.principalId ?? "unknown",
        principal_trust: principal,
        venue_type: venue,
        audience_scope: audience,
        event_category: "perception_committed",
        modality,
        summary_text: input.text,
        payload_json: JSON.stringify({
          venue,
          audience,
          modality,
          thread: input.thread,
          profile_id: resolved.route.profileId,
          matched_rule_id: resolved.route.matchedRuleId
        }),
        state_rev_after: coordinator.getSnapshot().state_rev,
        active_modules_mask: 31
      });

      this.adminServer.broadcastTelemetry(
        "[EVENT]",
        {
          event_id: eventId,
          channel_id: channelId,
          venue_type: venue,
          audience_scope: audience,
          profile_id: resolved.route.profileId,
          routed_model: routedBinding?.modelId ?? null,
          ...(options.eventId ? {} : { summary_text: input.text })
        },
        target,
        nowMs
      );
    }

    // Stage 1: Gate & Perception Policy Filters
    options.onStage?.("gate");
    const policyVerdicts: PolicyGateVerdict[] = [];
    let policyGateStatus: "PASS" | "INTERCEPTED_POLICY" = "PASS";
    let suppressedReplyText: string | undefined;
    let filteredText = input.text;

    for (const filterEntry of sortFacetsByPriority(host.listFacets(perceptionFilterFacet))) {
      if (!host.allowsAudienceScope(filterEntry.packageId, audience, filterEntry.facetId)) continue;
      const filterResult = await host.invokeFacetAsync(filterEntry, (facet) =>
        facet.onEvent(
          {
            lifecycle: "commit",
            text: filteredText,
            virtual_ts_ms: nowMs
          },
          channelId,
          nowMs
        )
      );
      if (filterResult?.kind === "suppress") {
        policyGateStatus = "INTERCEPTED_POLICY";
        policyVerdicts.push({
          gate_id: filterEntry.packageId,
          status: "INTERCEPTED_POLICY",
          reason: "PERCEPTION_FILTER_SUPPRESSED"
        });
        suppressedReplyText = "Input handled by local policy guard.";
        break;
      }
      if (filterResult?.kind === "pass" && typeof filterResult.event?.text === "string") {
        filteredText = filterResult.event.text;
        policyVerdicts.push({ gate_id: filterEntry.packageId, status: "PASS" });
      }
    }

    if (options.preview && policyGateStatus === "INTERCEPTED_POLICY") {
      throw new Error("Local intervention handles this input without model inference");
    }

    const studioConfig = options.preview ?? readConsoleStudioConfig(this.instanceDir);
    const snapBefore = coordinator.getSnapshot();
    const stateRevBefore = snapBefore.state_rev;
    const preState = { ...snapBefore.D2_CONTINUOUS_STATES.values };
    const primaryRoleMeta = resolveRolePreset(
      resolved.profile.roleArchetype || studioConfig.agentStudio.primaryRole
    );
    const effectivePublicMask =
      resolved.route.socialMaskActive || audience !== "only_owner" || principal !== "owner_verified";
    const response = selectResponseContract(host, studioConfig.agentStudio.responseContract, audience);
    const continuous = this.getContinuousStates(modeKey);

    const previousFocus = this.attention.get(target);
    const attentionFacet = !options.preview && host.listFacets(cognitionAttentionArbitratorFacet)[0];
    const focus =
      attentionFacet &&
      host.invokeFacet(attentionFacet, (facet) =>
        facet.arbitrate({
          candidates: [
            ...new Set([
              channelId,
              ...this.channelGateway.listConnections(modeKey).map((connection) => connection.channel_id)
            ])
          ].map((id) => ({
            channel_id: id,
            salience: Number(id === channelId),
            urgent_priority: id === channelId && policyGateStatus === "INTERCEPTED_POLICY"
          })),
          current_channel_id: previousFocus?.channelId ?? null,
          last_switch_ts_ms: previousFocus?.switchedAt ?? nowMs,
          now_ts_ms: nowMs,
          events: [{ channel_id: channelId, event_type: "perception_committed" }]
        })
      );
    if (focus && focus.switched) {
      this.attention.set(target, { channelId: focus.selected_channel_id, switchedAt: nowMs });
      this.adminServer.broadcastTelemetry("[SYS]", { action: "attention_focus", ...focus }, target, nowMs);
    }

    // Stage 2: Memory & Knowledge Recall
    options.onStage?.("recall");
    const retrieval = retriever.retrieve({
      query_text: filteredText,
      audience_scope: audience,
      principal_trust: principal,
      current_virtual_ts: nowMs
    });
    const recalledMemories = retrieval.recalled_memories.map((memory) => ({
      memory_id: memory.memory_id,
      memory_tier: memory.memory_tier,
      epistemic_type: memory.epistemic_type,
      visibility_scope: memory.visibility_scope,
      taint_level: memory.taint_level,
      score: memory.score,
      content_text: memory.content_text,
      source_event_ids: storage
        .getMemoryLineage(memory.memory_id)
        .filter((edge) => edge.child_memory_id === memory.memory_id && edge.parent_type === "event")
        .map((edge) => edge.parent_id)
    }));

    const collections = allowedCollections(
      storage,
      profileMounts(storage, resolved.profile),
      audience,
      principal === "owner_verified"
    );
    const allowedFn = () => (options.preview ? collections : this.eventKnowledgeCollections(storage, eventId));
    const rawKbHits = filteredText
      ? await searchKnowledge(this, storage, filteredText, collections, signal, allowedFn)
      : { results: [] };
    const currentAllowed = allowedFn();
    const knowledgeHits = rawKbHits.results.filter(
      (h) =>
        currentAllowed.includes(h.collectionId) &&
        h.score >= instanceProfiles.capabilities.knowledge.honestForgetThreshold
    );
    const knowledgeEvidence = knowledgeHits.map((hit, index) => ({
      markerNum: index + 1,
      marker: `K${index + 1}`,
      chunkId: hit.chunkId,
      title: hit.title,
      excerpt: hit.excerpt
    }));

    // Stage 3: Blackboard & Context Compilation
    options.onStage?.("blackboard");
    const computeEnergy =
      continuous.compute_energy ?? continuous["companion.metabolic_energy"] ?? 1;
    const stateValence =
      continuous.state_valence ?? continuous["companion.mood_valence"] ?? 0;

    const compiledStudioPrompt = compileStudioPrompt(studioConfig, {
      audienceScope: effectivePublicMask ? "public_all" : "only_owner",
      venueType: venue,
      platform: channelId,
      continuousStates: effectivePublicMask ? undefined : continuous
    });

    const sessionId = createHash("sha256")
      .update(JSON.stringify([manifest.instance_id, target, channelId, sessionKey]))
      .digest("hex");
    const dynamicLlmConfig = resolveProviderConfig(
      infrastructure,
      routedBinding,
      this.hostDir,
      this.instanceDir,
      sessionId
    );
    const history = snapBefore.D1_WORKING_TURN.recent_turns;
    const modelWindow = getEffectiveModelContextWindow(dynamicLlmConfig);
    const canReplay = (turn: (typeof history)[number]) => {
      const event = storage.getEventById(turn.event_id.replace(/:w1$/, ""));
      if (
        !event ||
        event.redacted_at_ts_ms !== null ||
        event.source_channel_id !== channelId ||
        event.principal_id !== input.principalId ||
        event.audience_scope !== audience
      ) {
        return false;
      }
      try {
        const meta = JSON.parse(event.payload_json);
        return (
          !meta?.channel_process_redacted &&
          meta?.thread === input.thread &&
          meta?.profile_id === resolved.profile.id &&
          !(turn.role === "assistant" && meta.knowledge_consulted)
        );
      } catch {
        return false;
      }
    };

    const windowPlan = planDialogueWindow(
      dynamicLlmConfig,
      { userText: filteredText, compiledBlackboardText: "" },
      resolved.route.maxContextTokens
    );
    const effectiveBlackboardBudget = windowPlan?.useModelWindow
      ? windowPlan.maxInputTokens
      : resolved.route.maxContextTokens || studioConfig.agentStudio.maxBlackboardTokens || 2_200;

    const replayableTurns = effectivePublicMask ? [] : history.filter(canReplay);
    let workingTurnText = "";
    if (!effectivePublicMask) {
      if (modelWindow === undefined) {
        workingTurnText = replayableTurns
          .slice(-24)
          .map((turn) => `${turn.role}: ${turn.text}`)
          .join("\n");
      } else {
        const charCap = Math.max(0, Math.floor((windowPlan?.maxInputTokens ?? 4096) * 2.2));
        const picked: string[] = [];
        let usedChars = 0;
        for (let i = replayableTurns.length - 1; i >= 0; i--) {
          const line = `${replayableTurns[i]!.role}: ${replayableTurns[i]!.text}`;
          if (usedChars + line.length > charCap) break;
          picked.unshift(line);
          usedChars += line.length + 1;
        }
        workingTurnText = picked.join("\n");
      }
    }

    const extraSlots: DynamicBlackboardSlotInput[] = [];
    const promptSources: PromptSourcePart[] = compiledStudioPrompt.bricks.map((brick) => ({
      id: "studio/" + brick.id,
      version: createHash("sha256")
        .update(studioConfig.agentStudio.promptBricks.find((item) => item.id === brick.id)?.template ?? "")
        .digest("hex"),
      field: "system",
      authority: "host_profile",
      source: brick.source,
      text: brick.rendered,
      budget: brick.maxTokens,
      disposition: brick.reason ?? "included"
    }));

    if (!effectivePublicMask && studioConfig.agentStudio.referenceBooks.length > 0) {
      const refEntries = studioConfig.agentStudio.referenceBooks.map((item) => ({
        entry_id: item.id,
        keys: item.keys,
        secondary_keys: item.secondaryKeys,
        content: item.content,
        enabled: item.enabled,
        priority: item.priority,
        recursive_depth: 3,
        max_token_budget: item.tokenBudget
      }));
      const activated = await decodeLorebookSimulation(host, refEntries, filteredText).catch(() => []);
      if (activated.length > 0) {
        const refText = activated
          .map((entry) =>
            typeof entry === "object" && entry !== null && "content" in entry
              ? String((entry as { content: unknown }).content)
              : JSON.stringify(entry)
          )
          .filter(Boolean)
          .join("\n");
        if (refText) {
          extraSlots.push({ slot_id: "slot.reference_books", content: refText, max_tokens: 400, priority: 75 });
          promptSources.push({
            id: "studio/reference_books",
            version: "1",
            field: "system",
            authority: "host_profile",
            source: "reference_books",
            text: refText,
            budget: 400,
            disposition: "included"
          });
        }
      }
    }

    for (const contrib of sortFacetsByPriority(host.listFacets(cognitionContextContributorFacet))) {
      if (!host.allowsAudienceScope(contrib.packageId, audience, contrib.facetId)) continue;
      const readable = selectReadableSnapshot(host, contrib.packageId, snapBefore);
      const contributed = await host.invokeFacetAsync(contrib, (facet) =>
        facet.contributeToBlackboard(readable, 240, { text: filteredText })
      );
      if (contributed?.text) {
        extraSlots.push({ slot_id: contributed.slot_id, content: contributed.text, max_tokens: 240, priority: 85 });
        if (contrib.packageId === "ai0.perception.crisis-safety-guard" && contributed.text.includes("安全守卫")) {
          policyGateStatus = "INTERCEPTED_POLICY";
          policyVerdicts.push({
            gate_id: contrib.packageId,
            status: "INTERCEPTED_POLICY",
            reason: "CRISIS_SUPPORT_GUIDANCE"
          });
        }
      }
    }

    if (!options.preview && policyGateStatus === "INTERCEPTED_POLICY") {
      const ym = new Date(nowMs).toISOString().slice(0, 7);
      storage.incrementPolicyInterventionCount(ym);
    }

    const compiledBlackboard = await agent.blackboardCompiler.compile(
      snapBefore,
      {
        max_total_tokens: effectiveBlackboardBudget,
        tier0_safety_invariants: "",
        narrative_self_text: archiveConfig.narrative,
        memory_projection_text: recalledMemories.slice(0, 6).map((m) => m.content_text).join("\n"),
        ...(windowPlan?.useModelWindow
          ? { slot_token_budgets: { "slot.tier1_working_turn": Math.max(520, effectiveBlackboardBudget - 1_200) } }
          : {}),
        ...(workingTurnText
          ? { slot_content: { "slot.tier1_working_turn": workingTurnText } }
          : {}),
        ...(extraSlots.length > 0 ? { extra_slots: extraSlots } : {})
      },
      audience
    );

    const routeDecision = this.computeRouter.routeForRegion("W1_fast_dialogue", computeEnergy, 1.0);
    const routedModelId =
      dynamicLlmConfig?.model ??
      routedBinding?.modelId ??
      routeDecision.selected_model_id ??
      routeDecision.primary_model_id;

    const contextData: Record<string, string> = {};
    for (const slot of compiledBlackboard.slots) {
      if (!slot.locked && slot.content) contextData[slot.slot_id] = slot.content;
    }

    // Stage 4: Generating via ComposedAgentRuntime.runScopedTurn
    options.onStage?.("generating");
    let surfaceUtterance = suppressedReplyText ?? "";
    let chosenStrategy = "policy_guard_interception";
    let rationaleText = chosenStrategy;
    let providerUsed = "local";
    let modelUsed = "policy-guard";
    let usage: import("@ai0/protocol").ChannelTokenUsage | undefined;
    let proposedImpulse: Record<string, string> = {};

    if (suppressedReplyText === undefined) {
      const infer = channelInference({
        studio: studioConfig,
        host,
        agent,
        response,
        currentStudio: options.preview ? undefined : () => readConsoleStudioConfig(this.instanceDir),
        upstream: this.channelUpstream,
        modelPackageId: this.dialogueModelPackageId,
        sandboxFallback: this.allowDeterministicSandbox,
        preview: Boolean(options.preview),
        trace: options.preview ? undefined : traceLease,
        channelId,
        sessionId,
        principalId: input.principalId ?? "owner:local"
      });

      const synthesisInput: DialogueSynthesisInput = {
        stepId: eventId,
        userText: filteredText,
        compiledBlackboardText: compiledBlackboard.compiled_prompt_text,
        personaName: studioConfig.agentStudio.displayName,
        coreSystemPrompt: studioConfig.agentStudio.coreSystemPrompt
          ? [
              primaryRoleMeta?.label ? `[Role: ${primaryRoleMeta.label}]` : "",
              studioConfig.agentStudio.coreSystemPrompt
            ]
              .filter(Boolean)
              .join("\n")
          : undefined,
        signaturePhrases: studioConfig.agentStudio.signaturePhrases,
        bannedCliches: studioConfig.agentStudio.bannedCliches,
        venueType: venue,
        audienceScope: audience,
        socialMaskActive: effectivePublicMask,
        stateValence,
        computeEnergy,
        throttledDowngraded: routeDecision.throttled_fallback,
        recalledMemorySnippets: recalledMemories.slice(0, 6).map((m) => m.content_text),
        knowledgeEvidence: knowledgeEvidence.map(({ marker, title, excerpt }) => ({ marker, title, excerpt })),
        contextData,
        promptSources,
        routedModelId,
        dynamicLlmConfig
      };

      const generated = await infer(synthesisInput, signal, options.onReasoning);
      signal.throwIfAborted();
      surfaceUtterance = generated.surface_utterance;
      chosenStrategy = typeof generated.chosen_strategy === "string" ? generated.chosen_strategy : "universal_agent_turn";
      rationaleText = typeof generated.rationale === "string" ? generated.rationale : chosenStrategy;
      providerUsed = generated.provider_used;
      modelUsed = generated.model_used;
      usage = generated.usage;

      const impulses = generated.projectStateImpulses?.(preState) ?? {};
      if (Object.keys(impulses).length > 0) {
        const nextValues: Record<string, number> = { ...preState };
        for (const [k, delta] of Object.entries(impulses)) {
          if (typeof delta === "number" && Number.isFinite(delta)) {
            proposedImpulse[k] = delta >= 0 ? `+${delta.toFixed(3)}` : delta.toFixed(3);
            nextValues[k] = Math.max(-1, Math.min(1, (nextValues[k] ?? 0) + delta));
          }
        }
        coordinator.submitProposal({
          proposal_id: `impulse:${eventId}`,
          domain: "D2_CONTINUOUS_STATES",
          base_rev: coordinator.getSnapshot().domain_revs.D2_CONTINUOUS_STATES,
          source_event_ids: [eventId],
          payload: { values: nextValues }
        });
      }
    }

    // Record user turn into D1_WORKING_TURN; assistant turn is committed upon delivery receipt confirmation
    coordinator.submitProposal({
      proposal_id: `turn_u:${eventId}`,
      domain: "D1_WORKING_TURN",
      base_rev: coordinator.getSnapshot().domain_revs.D1_WORKING_TURN,
      source_event_ids: [eventId],
      payload: { append_turn: { event_id: eventId, role: "user", text: input.text } }
    });

    const intentId = `int_${eventId}`;
    const communicativeIntent: CommunicativeIntentEnvelope = {
      intentId,
      correlationEventId: eventId,
      intent: "communicate",
      utterance: surfaceUtterance,
      deliveryConstraints: {
        audienceScope: audience
      }
    };

    const hasTargetChannel =
      this.channelGateway.listConnections(modeKey).some((connection) => connection.channel_id === channelId) ||
      this.channelGateway.negotiator.hasChannel(channelId);

    let expression;
    if (hasTargetChannel) {
      const dispatch = this.channelGateway.negotiator.negotiate(communicativeIntent, channelId);
      if (dispatch.status === "held_pending_compliant_channel") {
        throw new PendingExpressionDelivery(communicativeIntent, channelId);
      }
      expression = dispatch.envelope;
    } else {
      expression = ExpressionEnvelopeSchema.parse({
        intent_id: intentId,
        correlation_event_id: eventId,
        chunk_seq: 0,
        is_final: true,
        action_type: "speak",
        fallback_text: surfaceUtterance,
        delivery_constraints: communicativeIntent.deliveryConstraints,
        extensions: {}
      });
    }

    const snapAfter = coordinator.getSnapshot();
    const trace = projectTurnTrace({
      traceId: `trace_${eventId}`,
      targetInstance: target,
      turnEventId: eventId,
      virtualTsMs: nowMs,
      stateRevBefore,
      stateRevAfter: snapAfter.state_rev,
      principal,
      venueType: venue,
      audienceScope: audience,
      modality,
      summaryText: input.text,
      policyGateStatus,
      policyGateVerdicts: policyVerdicts,
      sqlAudienceFilterEnforced: retrieval.sql_audience_filter_enforced,
      recalledMemories,
      preState,
      proposedImpulse,
      clampedPostState: snapAfter.D2_CONTINUOUS_STATES.values,
      chosenStrategy,
      rationaleText,
      expression,
      deliveryReceipt: null
    });

    const usedMemoryIds = recalledMemories.map((m) => m.memory_id);
    const usedKnowledge = knowledgeEvidence.length > 0;

    storage.runInTransaction(() => {
      storage.saveTurnDecisionTrace(trace);
      if (usedMemoryIds.length > 0) {
        storage.sqlite
          .prepare("UPDATE event_log SET payload_json=json_set(payload_json,'$.used_memory_ids',json(?)) WHERE event_id=?")
          .run(JSON.stringify(usedMemoryIds), eventId);
      }
      if (usedKnowledge) {
        storage.sqlite
          .prepare("UPDATE event_log SET payload_json=json_set(payload_json,'$.knowledge_consulted',1) WHERE event_id=?")
          .run(eventId);
      }
      for (const s of knowledgeEvidence) {
        storage.sqlite
          .prepare(
            "INSERT OR IGNORE INTO knowledge_turn_sources(event_id,chunk_id,marker) SELECT ?,chunk_id,? FROM knowledge_chunks WHERE chunk_id=?"
          )
          .run(eventId, s.markerNum, s.chunkId);
      }
      if (
        principal === "owner_verified" &&
        audience === "only_owner" &&
        input.text.trim().length >= 8 &&
        !/(忘掉|遗忘|forget)/iu.test(input.text)
      ) {
        storage.insertMemoryWithLineage(
          {
            memory_id: `mem_${eventId}`,
            memory_tier: "episodic_experience",
            epistemic_type: "observed_firsthand",
            attributed_principal: "owner:local",
            visibility_scope: "only_owner",
            taint_level: "trusted_owner",
            content_text: `对话记录：${input.text.slice(0, 140)}`,
            created_virtual_ts: nowMs,
            last_recalled_ts: nowMs,
            valid_from_virtual_ts: nowMs,
            created_at_rev: snapAfter.state_rev
          },
          [{ parent_type: "event", parent_id: eventId, relation_type: "derived_from" }]
        );
      }
    });

    this.adminServer.broadcastTelemetry(
      "[TRACE]",
      { trace_id: trace.trace_id, rev: trace.state_rev_after },
      target,
      nowMs
    );
    if (!options.eventId) this.lastIntentEventId.set(expression.intent_id, eventId);

    return {
      event_id: eventId,
      expression,
      modelRequestId: [eventId, eventId + "/0"].find((id) => this.modelRequests[modeKey].has(id)),
      sources: this.knowledgeSources(modeKey, eventId),
      trace,
      compiledBlackboard,
      route: routeDecision,
      provider: { name: providerUsed, model: modelUsed },
      usage,
      resolvedRoute: { ...resolved.route, primaryChat: routedBinding ?? resolved.route.primaryChat }
    };
  }

  private eventKnowledgeCollections(storage: CoordinatorStorageMutator, eventId: string) {
    const event = storage.getEventById(eventId);
    if (!event || event.redacted_at_ts_ms !== null) return [];
    const config = readInstanceProfileConfig(this.instanceDir);
    const profile = config.profiles.find((p) => p.id === JSON.parse(event.payload_json).profile_id);
    return allowedCollections(
      storage,
      profile ? profileMounts(storage, profile) : [],
      event.audience_scope,
      event.principal_trust === "owner_verified"
    );
  }

  knowledgeSources(mode: "live" | "sandbox", eventId: string) {
    const storage = mode === "live" ? this.storage : this.sandboxStorage;
    return turnKnowledgeSources(storage, eventId, this.eventKnowledgeCollections(storage, eventId));
  }

  commitDelivery(mode: "live" | "sandbox", eventId: string, status: "completed" | "interrupted", offset: number) {
    const storage = mode === "live" ? this.storage : this.sandboxStorage;
    const coordinator = mode === "live" ? this.coordinator : this.sandboxCoordinator;
    const event = storage.getEventById(eventId);
    const trace = storage.getDecisionTraceByEvent(eventId);
    if (!event || event.redacted_at_ts_ms !== null || !trace) throw new Error("UNKNOWN_TURN");
    const existing = trace.steps.step8_delivery_receipt;
    if (existing) return existing;
    const text = Array.from(trace.steps.step7_emitted_intent.fallback_text);
    const receipt = {
      status,
      spoken_char_offset: Math.min(text.length, Math.max(0, offset)),
      degraded_extensions: [] as string[]
    };
    storage.runInTransaction(() => {
      storage.updateTurnTraceDeliveryReceipt(eventId, receipt);
      if (status === "completed") {
        countDeliveredSources(storage, eventId, text.slice(0, receipt.spoken_char_offset).join(""), Date.now());
      }
      if (receipt.spoken_char_offset) {
        coordinator.submitProposal({
          proposal_id: "delivery:" + eventId,
          domain: "D1_WORKING_TURN",
          base_rev: coordinator.getSnapshot().domain_revs.D1_WORKING_TURN,
          source_event_ids: [eventId],
          payload: {
            append_turn: {
              event_id: eventId + ":w1",
              role: "assistant",
              text: text.slice(0, receipt.spoken_char_offset).join("")
            }
          }
        });
      }
    });
    return receipt;
  }

  handleChannelInterrupt(
    input: {
      channel_id?: string;
      intent_id: string;
      spoken_char_offset: number;
      full_text: string;
      mode?: "live" | "sandbox";
    },
    eventId?: string
  ) {
    const isSandbox = input.mode === "sandbox";
    const storage = isSandbox ? this.sandboxStorage : this.liveStorage;
    const turnEventId = eventId ?? this.lastIntentEventId.get(input.intent_id);
    const trace = turnEventId ? storage.getDecisionTraceByEvent(turnEventId) : undefined;
    if (!turnEventId || !trace || trace.steps.step7_emitted_intent.intent_id !== input.intent_id) {
      throw new Error("UNKNOWN_TURN");
    }
    const length = Array.from(trace.steps.step7_emitted_intent.fallback_text).length;
    const receipt = this.commitDelivery(
      isSandbox ? "sandbox" : "live",
      turnEventId,
      input.spoken_char_offset >= length ? "completed" : "interrupted",
      input.spoken_char_offset
    );
    const offset = receipt.spoken_char_offset;
    const unsaidRemainder = Array.from(trace.steps.step7_emitted_intent.fallback_text).slice(offset).join("");

    this.adminServer.broadcastTelemetry(
      "[TRACE]",
      {
        event: "barge_in_interrupted",
        ...(input.channel_id ? { channel_id: input.channel_id } : {}),
        intent_id: input.intent_id,
        spoken_char_offset: offset,
        ...(eventId ? {} : { unsaid_remainder: unsaidRemainder })
      },
      isSandbox ? "sandbox:console" : "live"
    );

    return {
      intent_id: input.intent_id,
      spoken_char_offset: offset,
      unsaid_remainder: unsaidRemainder
    };
  }

  clearChannelTranscript(_channelId?: string, _mode: "live" | "sandbox" = "live"): { ok: true; cleared: number } {
    return { ok: true, cleared: 0 };
  }

  async buildConsoleLiveSnapshot(mode: "live" | "sandbox" = "live"): Promise<ConsoleLiveSnapshot> {
    await this.refreshCapabilities();
    const isSandbox = mode === "sandbox";
    const storage = isSandbox ? this.sandboxStorage : this.liveStorage;
    const clock = isSandbox ? this.sandboxClock : this.virtualClock;
    const agent = isSandbox ? this.sandboxAgent : this.liveAgent;
    const coordinator = agent.coordinator;
    const compiler = agent.blackboardCompiler;
    const extHost = isSandbox ? this.sandboxExtensionHost : this.extensionHost;
    const snapshot = coordinator.getSnapshot();
    const archiveConfig = readInstanceArchiveConfig(this.instanceDir);

    const events = storage.listEvents({ limit: 50 });
    const memories = storage.queryMemoriesWithAudienceGuard({
      audience_scope: "only_owner",
      principal_trust: "owner_verified",
      current_virtual_ts: clock.nowMs(),
      limit: 50
    });
    const edgeRows = storage.sqlite
      .prepare("SELECT child_memory_id, parent_id FROM memory_lineage_edges")
      .all() as Array<{ child_memory_id: string; parent_id: string }>;
    const edgesByChild = new Map<string, string[]>();
    for (const row of edgeRows) {
      const list = edgesByChild.get(row.child_memory_id) ?? [];
      list.push(row.parent_id);
      edgesByChild.set(row.child_memory_id, list);
    }

    const kbRows = listKnowledgeCollections(storage);
    const collectionIds = kbRows.map((c) => c.id);

    const traces = storage.listDecisionTraces(20);
    const compiled = await compiler.compile(
      snapshot,
      {
        max_total_tokens: 2_200,
        tier0_safety_invariants: "",
        narrative_self_text: archiveConfig.narrative,
        memory_projection_text: memories.slice(0, 4).map((m) => m.content_text).join("\n")
      },
      "only_owner"
    );

    const redactionCount = await readRedactionLedgerCount(this.instanceDir);
    if (!isSandbox && storage !== this.liveStorage) return this.buildConsoleLiveSnapshot(mode);
    const milestones = storage.listMilestones(20).map((item) => ({
      id: item.milestone_id,
      title: item.title,
      moment: new Date(item.unlocked_virtual_ts).toISOString().slice(0, 10),
      note: item.category,
      completed: true,
      conditions: []
    }));

    const recentTranscript: ConsoleLiveSnapshot["recentTranscript"] = [];
    for (const trace of [...traces].reverse().slice(-6)) {
      const delivered = trace.steps.step8_delivery_receipt;
      const generated = trace.steps.step7_emitted_intent.fallback_text;
      recentTranscript.push({
        id: `${trace.turn_event_id}:u`,
        role: "user",
        text: trace.steps.step1_perception.summary_text,
        timestamp: new Date(trace.virtual_ts_ms).toISOString().slice(11, 19)
      });
      if (!delivered || !["completed", "interrupted"].includes(delivered.status) || !delivered.spoken_char_offset) {
        continue;
      }
      recentTranscript.push({
        id: `${trace.turn_event_id}:a`,
        role: "assistant",
        text: Array.from(generated).slice(0, delivered.spoken_char_offset).join(""),
        timestamp: new Date(trace.virtual_ts_ms).toISOString().slice(11, 19)
      });
    }

    const telemetryEntries: ConsoleLiveSnapshot["telemetryEntries"] = this.mutableState.telemetryFrames
      .filter((frame) => frame.target_instance === (isSandbox ? "sandbox:console" : "live"))
      .slice(-40)
      .map((frame) => ({
        id: `tel_${frame.sequence}`,
        track: frame.track.replace(/[\[\]]/g, "") as "EVENT" | "TRACE" | "AGENCY" | "SYS",
        timestamp: new Date(frame.timestamp_ms).toISOString().slice(11, 19),
        message: typeof frame.payload === "string" ? frame.payload : JSON.stringify(frame.payload)
      }));
    if (telemetryEntries.length === 0) {
      for (const evt of events.slice(0, 8)) {
        telemetryEntries.push({
          id: evt.event_id,
          track: evt.event_category === "sleep_consolidation_run" ? "AGENCY" : "EVENT",
          timestamp: new Date(evt.virtual_ts_ms).toISOString().slice(11, 19),
          message: `[${evt.source_channel_id}/${evt.audience_scope}] ${evt.summary_text}`
        });
      }
    }

    const { infrastructure, instanceProfiles } = ensureOrthogonalStoresMigrated(this.instanceDir, this.hostDir);
    const profiles = instanceProfiles.profiles.map((p) => ({
      ...p,
      knowledgeCollectionIds: profileMounts(storage, p, collectionIds)
    }));
    const mountedCollections = new Set(profiles.flatMap((p) => p.knowledgeCollectionIds));
    const providerUsages = Object.fromEntries(
      infrastructure.providerSources.map((src) => [src.id, findProviderReferences(src.id, instanceProfiles)])
    );
    const modelUsages = Object.fromEntries(
      infrastructure.modelInstances.map((mdl) => [
        mdl.id,
        findProviderReferences(mdl.sourceId, instanceProfiles, mdl.modelId, mdl.id)
      ])
    );
    const skills = listAgentSkills(this.instanceDir, this.bundledSkillsDir);
    const studioConfig = readConsoleStudioConfig(this.instanceDir, archiveConfig.identity.display_name);
    const inactive = !isSandbox && !this.hasActiveInstance;

    studioConfig.systemSettings = { ...infrastructure.systemSettings };
    studioConfig.ragSettings = {
      chunkSize: instanceProfiles.capabilities.knowledge.chunkSize,
      chunkOverlap: instanceProfiles.capabilities.knowledge.chunkOverlap,
      topK: instanceProfiles.capabilities.knowledge.topK,
      denseWeight: instanceProfiles.capabilities.knowledge.denseWeight,
      bm25Weight: instanceProfiles.capabilities.knowledge.bm25Weight,
      uncertaintyThreshold: instanceProfiles.capabilities.knowledge.honestForgetThreshold
    };
    const activeDefaultProfile =
      instanceProfiles.profiles.find((p) => p.id === instanceProfiles.defaultProfileId) ?? instanceProfiles.profiles[0];
    if (activeDefaultProfile) {
      studioConfig.computeBudgetPolicy = {
        dailyTokenBudget: activeDefaultProfile.computeBudgetPolicy.dailyTokenBudget,
        usedTokensToday: activeDefaultProfile.computeBudgetPolicy.usedTokensToday,
        fallbackThresholdPct: activeDefaultProfile.computeBudgetPolicy.throttleThresholdPct,
        emergencyReservePct: activeDefaultProfile.computeBudgetPolicy.emergencyReservePct,
        autoDowngradeEnabled: activeDefaultProfile.computeBudgetPolicy.autoDowngradeEnabled
      };
      studioConfig.attentionPolicy = {
        focusHysteresisMs: activeDefaultProfile.conversationGate.focusHysteresisMs,
        neverBroadcastAll: activeDefaultProfile.conversationGate.neverBroadcastAll,
        retractDraftAwareness: activeDefaultProfile.conversationGate.retractDraftAwareness,
        habituationDecayRate: activeDefaultProfile.conversationGate.habituationDecayRate
      };
    }
    for (const plugin of this.pluginLoader.listPlugins()) {
      const manifest = plugin.manifest;
      if (!studioConfig.ecosystem.plugins.some((item) => item.id === manifest.extension_id)) {
        studioConfig.ecosystem.plugins.push({
          id: manifest.extension_id,
          name: manifest.display_name,
          version: manifest.version,
          bus: manifest.facets[0] ?? "extension.service",
          carrier: manifest.carrier_kind,
          enabled: plugin.enabled,
          description: "",
          configFields: []
        });
      }
    }
    const connections = this.channelGateway.listConnections(mode);
    const conversations = buildConversationsList(storage, studioConfig, instanceProfiles);
    const availableInstances = inactive ? [] : this.listAgentInstances();
    const d2Values = snapshot.D2_CONTINUOUS_STATES.values;

    return {
      hasActiveInstance: this.hasActiveInstance,
      readiness: this.computeReadiness(),
      hostBlueprints: listHostBlueprints(this.hostDir).map(({ blueprintId, blueprint }) => ({
        blueprintId,
        name: blueprint.display_name,
        description: blueprint.description,
        creator: blueprint.author || undefined,
        tags: blueprint.tags
      })),
      hostCards: listHostCharacterCards(this.hostDir).map(({ cardId, card }) => ({
        cardId,
        name: card.data.name,
        description: card.data.description,
        creator: card.data.creator || undefined,
        tags: card.data.tags
      })),
      instanceId: inactive ? "" : archiveConfig.manifest.instance_id,
      personaName: inactive
        ? "未实例化"
        : studioConfig.agentStudio.displayName || archiveConfig.identity.display_name,
      instanceDir: inactive ? "" : this.instanceDir,
      targetInstance: isSandbox ? "sandbox:console" : "live",
      stateRev: snapshot.state_rev,
      virtualTsMs: clock.nowMs(),
      virtualOffsetHours: isSandbox ? this.mutableState.virtualOffsetHours : 0,
      capabilityRevision: this.pluginLoader.revision,
      activeConnections: connections.length,
      connectedChannelIds: [...new Set(connections.map((session) => session.channel_id))],
      eventsCount: inactive
        ? 0
        : Number(storage.sqlite.prepare("SELECT COUNT(*) AS n FROM event_log WHERE redacted_at_ts_ms IS NULL").get()?.n),
      memoriesCount: inactive
        ? 0
        : Number(storage.sqlite.prepare("SELECT COUNT(*) AS n FROM memories WHERE invalidated_at_ts IS NULL").get()?.n),
      tracesCount: inactive
        ? 0
        : Number(storage.sqlite.prepare("SELECT COUNT(*) AS n FROM turn_decision_traces").get()?.n),
      redactionLedgerCount: redactionCount,
      computeEnergy: d2Values.compute_energy ?? d2Values["companion.metabolic_energy"],
      scheduleEnergy: d2Values.schedule_energy ?? d2Values["companion.circadian_energy"],
      stateValence: d2Values.state_valence ?? d2Values["companion.mood_valence"],
      socialLonging: d2Values.proactive_drive ?? d2Values["companion.social_longing"],
      frictionTension: snapshot.D5_IDENTITY_NARRATIVE.active_tensions.filter((t) => !t.resolved).length,

      blackboardSlots: inactive
        ? []
        : compiled.slots.map((slot, idx) => ({
            id: slot.slot_id,
            label: slot.slot_id.replace(/^slot\./, "").replaceAll("_", " "),
            tokenCount: slot.tokens,
            quotaTokens: Math.max(slot.tokens + 80, 260),
            priority: idx + 1,
            summary: slot.content.slice(0, 96) || "Empty slot",
            locked: slot.locked
          })),
      compiledBlackboardPrompt: inactive ? "" : compiled.compiled_prompt_text,
      totalBlackboardTokens: inactive ? 0 : compiled.total_tokens,
      maxBlackboardTokens: inactive
        ? 0
        : studioConfig.agentStudio.maxBlackboardTokens || compiled.max_total_tokens,
      lineageNodes: memories.map((memory) => ({
        id: memory.memory_id,
        label: memory.content_text.slice(0, 22),
        memoryTier: memory.memory_tier,
        visibilityScope: memory.visibility_scope,
        taintLevel: memory.taint_level,
        contentText: memory.content_text,
        parentIds: edgesByChild.get(memory.memory_id) ?? [],
        sealed: memory.memory_tier === "restricted_policy_guard"
      })),
      knowledgePacks: kbRows.map((row) => ({
        id: row.id,
        name: row.name,
        documents: row.documents,
        citations: row.citations,
        mounted: mountedCollections.has(row.id),
        sampleText: ""
      })),
      milestones,
      extensions: this.pluginLoader.listPlugins().map((plugin) => {
        const id = plugin.manifest.extension_id;
        const mounted = extHost.getPackage(id);
        const cfgState = this.pluginLoader.getPluginConfig(extHost, id);
        return {
          id,
          displayName: plugin.manifest.display_name,
          description: plugin.manifest.description,
          author: plugin.manifest.author,
          tags: plugin.manifest.tags,
          version: plugin.manifest.version,
          origin: plugin.origin,
          pages: plugin.pages,
          moduleUrls: plugin.moduleUrls,
          uiSlots: this.pluginLoader.uiSlotsFor(plugin, extHost),
          missingAssets: plugin.missingAssets,
          generation: this.generation(id, mode),
          activationError: this.pluginLoader.activationError(extHost, id),
          carrier: plugin.manifest.carrier_kind,
          facets: plugin.manifest.facets,
          enabled: mounted?.status === "active",
          rev: cfgState.rev,
          readDomains: [...plugin.manifest.permissions.read_blackboard_domains],
          proposeDomains: [...plugin.manifest.permissions.propose_mutation_domains],
          maxAudienceScope: plugin.manifest.permissions.max_audience_scope,
          networkAccess: plugin.manifest.permissions.network_access,
          configFields: plugin.manifest.console_contributions?.config_fields,
          currentConfig: cfgState.config
        };
      }),
      consolidationJournal: inactive
        ? []
        : isSandbox
          ? events
              .filter((event) => event.event_category === "sleep_consolidation_run")
              .map((event) => ({
                title: "后台记忆固结",
                date: new Date(event.wall_ts_ms).toISOString(),
                content: event.summary_text
              }))
          : studioConfig.evolution.consolidationJournal.map(({ title, date, content }) => ({
              title,
              date,
              content
            })),
      recentTraces: traces,
      latestTrace: traces[0],
      telemetryEntries,
      homeostasisSamples: buildContinuousStateSamples(snapshot, studioConfig.agentStudio.scheduleAnchors),
      policyAuditMetrics: storage.getPolicyAuditMetrics(),
      pragmaStatus: storage.getTablePragmaStatus(),
      recentTranscript,
      studioConfig: inactive
        ? undefined
        : {
            ...studioConfig,
            agency: {
              ...studioConfig.agency,
              activeTasks: studioConfig.agency.activeTasks.map((task) => ({
                ...task,
                approvalCurrent: isTaskExecutionApproved(
                  task,
                  studioConfig.agency.subAgents.find((sub) => sub.id === task.subAgentId)
                )
              }))
            }
          },
      infrastructure,
      instanceProfiles: { ...instanceProfiles, profiles },
      providerUsages,
      modelUsages,
      skills,
      conversations,
      availableInstances,
      narrativeText: inactive ? undefined : archiveConfig.narrative
    };
  }

  close(): void {
    this.modelRequests.live.clear();
    this.modelRequests.sandbox.clear();
    clearInterval(this.capabilityTimer);
    this.archiveLifetime.abort();
    for (const controller of this.revoked.values()) controller.abort();
    for (const composition of this.compositions) void composition.dispose();
    this.liveAgent.stop();
    this.sandboxAgent.stop();
    this.liveStorage.close();
    this.sandboxStorage.close();
    for (const forkStorage of this.mutableState.sandboxForks.values()) {
      forkStorage.close();
    }
    rmSync(this.sandboxDir, { recursive: true, force: true });
  }
}

export function createDefaultDaemonRuntime(options: DefaultDaemonOptions = {}): Ai0DaemonRuntime {
  const sandboxDir = mkdtempSync(join(tmpdir(), "ai0-sandbox-console-"));
  const openedStores: CoordinatorStorageMutator[] = [];
  try {
    return composeDaemonRuntime(options, sandboxDir, (path) => {
      const storage = new CoordinatorStorageMutator(path);
      openedStores.push(storage);
      return storage;
    });
  } catch (error) {
    for (const storage of openedStores) storage.close();
    rmSync(sandboxDir, { recursive: true, force: true });
    throw error;
  }
}

function composeDaemonRuntime(
  options: DefaultDaemonOptions,
  sandboxDir: string,
  openStorage: (path: string) => CoordinatorStorageMutator
): Ai0DaemonRuntime {
  const explicitInstance = options.instanceDir === undefined ? undefined : resolve(options.instanceDir);
  const instancesRoot = resolve(
    options.instancesRoot ?? (explicitInstance ? dirname(explicitInstance) : "agents")
  );
  const hostDir = explicitInstance ? resolveHostInfrastructureDir(explicitInstance) : join(instancesRoot, "host");
  const discovered = explicitInstance ? undefined : discoverInstanceDirectories(instancesRoot)[0];
  const instanceDir =
    explicitInstance ?? (discovered ? join(instancesRoot, discovered) : join(sandboxDir, "unawakened-placeholder.agent"));
  const allowDeterministicSandbox = options.allowDeterministicSandbox === true;
  const hasActiveInstance = Boolean(explicitInstance || discovered);
  const layout = initializeInstanceDirectory(instanceDir, hasActiveInstance ? {} : { displayName: "未实例化" });
  if (!hasActiveInstance) readConsoleStudioConfig(instanceDir, "未实例化");
  const initialOrthogonal = ensureOrthogonalStoresMigrated(instanceDir, hostDir);
  const initialDefaultProfile =
    initialOrthogonal.instanceProfiles.profiles.find(
      (p) => p.id === initialOrthogonal.instanceProfiles.defaultProfileId
    ) ?? initialOrthogonal.instanceProfiles.profiles[0]!;
  const liveStorage = openStorage(layout.instanceCoreDatabasePath);
  const virtualClock = new VirtualClock({ targetInstance: targetInstanceOf(options.targetInstance) });

  const libraryIds = listKnowledgeCollections(liveStorage).map((c) => c.id);
  const config = initialOrthogonal.instanceProfiles;
  const profiles = config.profiles.map((p) => ({
    ...p,
    knowledgeCollectionIds: p.knowledgeCollectionIds.map((id) => {
      const [resolved] = mountedCollectionIds([id], libraryIds);
      return resolved && libraryIds.includes(resolved) ? resolved : id;
    })
  }));
  if (
    profiles.some((p, i) =>
      p.knowledgeCollectionIds.some((id, j) => id !== config.profiles[i]?.knowledgeCollectionIds[j])
    )
  ) {
    writeInstanceProfileConfig(instanceDir, { ...config, profiles });
  }

  const sandboxInstanceDir = join(sandboxDir, "sandbox.agent");
  const sandboxLayout = initializeInstanceDirectory(sandboxInstanceDir);
  const sandboxStorage = openStorage(sandboxLayout.instanceCoreDatabasePath);

  const instanceArchiveManager = new InstanceArchiveManager(instanceDir);
  const liveRetriever = new HybridMemoryRetriever(liveStorage);
  const liveHardForget = new HardForgetEngine(liveStorage.sqlite);
  const sandboxRetriever = new HybridMemoryRetriever(sandboxStorage);
  const sandboxHardForget = new HardForgetEngine(sandboxStorage.sqlite);
  const sandboxClock = new VirtualClock({
    targetInstance: "sandbox:console",
    initialVirtualTsMs: virtualClock.nowMs()
  });

  let runtimeRef: Ai0DaemonRuntime | undefined;
  const getLiveStorage = () => runtimeRef?.storage ?? liveStorage;
  const coordinatorTraces: KernelTurnTrace[] = [];

  const extensionHost = new ExtensionCoreHost({
    contractArchiveLedger: createContractArchiveLedger(getLiveStorage, virtualClock)
  });
  const sandboxExtensionHost = new ExtensionCoreHost({
    contractArchiveLedger: createContractArchiveLedger(() => sandboxStorage, sandboxClock)
  });

  const liveAgent = createUniversalAgent({
    host: extensionHost,
    clock: virtualClock,
    coordinatorStorage: createCoordinatorStorage(getLiveStorage, coordinatorTraces),
    sessionStorage: createSessionGraphStorage(getLiveStorage),
    stepJournal: createStepJournalStorage(getLiveStorage, virtualClock),
    idempotencyStore: createIdempotencyStore(getLiveStorage, virtualClock)
  });

  const sandboxAgent = createUniversalAgent({
    host: sandboxExtensionHost,
    clock: sandboxClock,
    coordinatorStorage: createCoordinatorStorage(() => sandboxStorage, coordinatorTraces),
    sessionStorage: createSessionGraphStorage(() => sandboxStorage),
    stepJournal: createStepJournalStorage(() => sandboxStorage, sandboxClock),
    idempotencyStore: createIdempotencyStore(() => sandboxStorage, sandboxClock)
  });

  const readOnlyView = createReadOnlyView(getLiveStorage);
  const consolidationWorker = new SleepConsolidationWorker(
    liveAgent.coordinator,
    readOnlyView,
    virtualClock,
    extensionHost
  );
  if (liveAgent.coordinator.reconcileInterruptedWorkOnRestore().length > 0) {
    liveAgent.taskWorker.hydrateFromCoordinator();
  }

  const repoPluginsRoot = resolve(
    options.builtinPluginsDir ?? fileURLToPath(new URL("../../../plugins", import.meta.url))
  );
  const bundledSkillsDir = join(repoPluginsRoot, "skills-and-mcp");
  const pluginLoader = new RuntimePluginLoader({
    instanceDir,
    ...(options.builtinPluginsDir ? { builtinPluginsDir: options.builtinPluginsDir } : {}),
    ...(options.userPluginsDir ? { userPluginsDir: options.userPluginsDir } : {}),
    ...(options.extraPluginDirs ? { extraPluginDirs: options.extraPluginDirs } : {})
  });
  const compositions = [new ExtensionComposition(), new ExtensionComposition()];

  const computeRouter = new ComputeQoSRouter(
    toComputeRouterConfig(buildRegionBindingsFromProfile(initialDefaultProfile))
  );
  const opportunityPool = new InteractionOpportunityPool(virtualClock);
  const ownerMasterToken = options.ownerMasterToken ?? randomBytes(32).toString("base64url");
  if (!ownerMasterToken) throw new TypeError("ownerMasterToken must not be empty.");

  const mutableState: DaemonMutableState = {
    virtualOffsetHours: 0,
    debounceWindowMs: initialDefaultProfile.conversationGate.debounceMs,
    scheduleAnchors: [
      { hour: 8, energy: 0.8 },
      { hour: 14, energy: 1.0 },
      { hour: 23, energy: 0.32 }
    ],
    telemetryFrames: [],
    sandboxForks: new Map()
  };

  let adminServerRef: PrivilegedAdminServer | undefined;
  const emitTelemetry = (
    track: AdminTelemetryTrack,
    payload: unknown,
    target: "live" | `sandbox:${string}` = "live",
    timestampMs = Date.now()
  ): void => {
    const frame: AdminTelemetryFrame | undefined = adminServerRef?.broadcastTelemetry(
      track,
      payload,
      target,
      timestampMs
    );
    if (frame) mutableState.telemetryFrames.push(frame);
  };

  const channelGateway = new ChannelProtocolGateway({
    renderPresentation: renderEmbodiedPresentation,
    extensionHost,
    clock: virtualClock,
    w1: {
      recordInterruption(record) {
        if (!runtimeRef) return;
        try {
          runtimeRef.handleChannelInterrupt({
            intent_id: record.intent_id,
            spoken_char_offset: record.spoken_char_offset,
            full_text: ""
          });
        } catch {
          // ignore unrecorded external intents
        }
      }
    }
  });

  const duplexPeerBus = new DuplexPeerBus({
    gateway: channelGateway,
    secretKey: ownerMasterToken,
    extensionHost,
    clock: virtualClock,
    onCommittedPerception: async (peer, batch, envelope) => {
      if (!runtimeRef) return;
      await runtimeRef.handleChannelTurn({
        channel_id: peer.channelId,
        principalId: peer.principalId,
        audience_scope: peer.maxAudienceCeiling,
        modality: envelope.modality,
        text: batch.text || envelope.summary_text
      });
    },
    onDeliveryInterruption: (peer, interruption) => {
      if (!runtimeRef) return;
      try {
        runtimeRef.handleChannelInterrupt({
          channel_id: peer.channelId,
          intent_id: interruption.intent_id,
          spoken_char_offset: interruption.spoken_char_offset,
          full_text: ""
        });
      } catch {
        // ignore unknown external intent ids
      }
    }
  });

  const handlerContext: DaemonHandlerContext = {
    get runtime() {
      return runtimeRef!;
    },
    refreshCapabilities: (changed) => runtimeRef!.refreshCapabilities(changed),
    reloadExtension: (id, mode, cfg, expected) => runtimeRef!.reloadExtension(id, mode, cfg, expected),
    reloadSingleExtension: (id, mode) => runtimeRef!.reloadSingleExtension(id, mode),
    reloadAllExtensions: () => runtimeRef!.reloadAllExtensions(),
    installExternalExtension: (input) => runtimeRef!.installExternalExtension(input),
    uninstallExternalExtension: (id, keepConfig) => runtimeRef!.uninstallExternalExtension(id, keepConfig),
    pluginLoader,
    bundledSkillsDir,
    channelGateway,
    get instanceDir() {
      return runtimeRef!.instanceDir;
    },
    hostDir,
    get storage() {
      return getLiveStorage();
    },
    sandboxStorage,
    get hardForgetEngine() {
      return runtimeRef!.hardForgetEngine;
    },
    sandboxHardForgetEngine: sandboxHardForget,
    get instanceArchiveManager() {
      return runtimeRef!.instanceArchiveManager;
    },
    virtualClock,
    sandboxClock,
    liveAgent,
    sandboxAgent,
    computeRouter,
    extensionHost,
    sandboxExtensionHost,
    opportunityPool,
    coordinatorTraces,
    state: mutableState,
    emitTelemetry,
    replaceLiveStorage(nextStorage) {
      runtimeRef!.replaceLiveStorage(nextStorage);
    }
  };

  const adminServer = new PrivilegedAdminServer({
    ownerToken: ownerMasterToken,
    handlers: createRealAdminHandlers(handlerContext)
  });
  adminServerRef = adminServer;
  adminServer.subscribeTelemetry((frame) => {
    if (mutableState.telemetryFrames.at(-1)?.sequence !== frame.sequence) {
      mutableState.telemetryFrames.push(frame);
      if (mutableState.telemetryFrames.length > 400) mutableState.telemetryFrames.shift();
    }
  });

  runtimeRef = new Ai0DaemonRuntime(
    instanceDir,
    instancesRoot,
    hostDir,
    hasActiveInstance,
    Boolean(options.llmConfig),
    allowDeterministicSandbox,
    ownerMasterToken,
    liveStorage,
    sandboxStorage,
    sandboxDir,
    instanceArchiveManager,
    liveRetriever,
    sandboxRetriever,
    liveHardForget,
    virtualClock,
    sandboxClock,
    liveAgent,
    sandboxAgent,
    consolidationWorker,
    computeRouter,
    extensionHost,
    sandboxExtensionHost,
    channelGateway,
    duplexPeerBus,
    adminServer,
    coordinatorTraces,
    mutableState,
    pluginLoader,
    compositions,
    bundledSkillsDir,
    {
      live: new ModelRequestJournal({ captureBodies: options.capturePromptBodies, now: Date.now }),
      sandbox: new ModelRequestJournal({ captureBodies: options.capturePromptBodies, now: Date.now })
    },
    options.llmConfig,
    options.dialogueModelPackageId
  );

  mountKnowledgeTaskExecutor(extensionHost, runtimeRef);
  mountInstanceMemoryProvider(extensionHost, () => runtimeRef!.hybridMemoryRetriever, virtualClock);
  mountInstanceMemoryProvider(sandboxExtensionHost, () => sandboxRetriever, sandboxClock);
  return runtimeRef;
}

export * from "./admin-handlers.js";
export * from "./studio-service.js";
export * from "./plugin-loader.js";
export * from "./cli.js";
