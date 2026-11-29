import { countDeliveredSources, turnKnowledgeSources } from "@ai0/storage";
import { ExtensionComposition, ExtensionCoreHost } from "@ai0/sdk";
import { type ComposedAgentRuntime } from "@ai0/agent-runtime";
import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ConsoleLiveSnapshot } from "@ai0/console-webui";
import { ChannelProtocolGateway, DuplexPeerBus, PrivilegedAdminServer, type AdminTelemetryTrack } from "@ai0/gateway";
import {
  AuthoritativeStateCoordinator,
  buildRegionBindingsFromProfile,
  ComputeQoSRouter,
  SleepConsolidationWorker,
  toComputeRouterConfig,
  VirtualClock,
  type CoordinatorDecisionTrace as KernelTurnTrace
} from "@ai0/cognition-core";
import type { AgentBindings, AgentOptions } from "@ai0/agent-core";
import {
  ProviderNotConfiguredError,
  UpstreamModelClient,
  type LlmProviderConfig,
  type ModelRequestJournal
} from "@ai0/model-providers";
import type { AgentModelAdapter, AgentStepManifest, ApprovalResumeDecision, DeploymentReadinessReport } from "@ai0/protocol";
import {
  CoordinatorStorageMutator,
  deleteExtensionRuntimeState,
  ensureOrthogonalStores,
  HardForgetEngine,
  HybridMemoryRetriever,
  initializeInstanceDirectory,
  InstanceArchiveManager,
  listAgentSkills,
  listHostBlueprints,
  listHostCharacterCards,
  readConsoleStudioConfig,
  readExtensionsState,
  readHostInfrastructureConfig,
  readHostOwnerClaim,
  readInstanceArchiveConfig,
  readInstanceProfileConfig,
  resolveInstanceTurnModelBinding,
  writeExtensionRuntimeConfig,
  type InstanceConsoleStudioConfig
} from "@ai0/storage";
import { type DaemonMutableState } from "./admin-handlers.js";
import { listAvailableAgentInstances } from "./studio-instance.js";
import { ChannelRequestPreview } from "./channel-inference.js";
import { resolveHostChatProvider, resolveProviderConfig } from "./runtime-provider.js";
import { AI0_OPENCODE_USER_AGENT } from "./host-provider-presets.js";
import { createUpstreamAgentAdapter, recordPreparedModelStep, tracePreparedRequest } from "./upstream-agent-adapter.js";
import { RuntimePluginLoader, type InstallExternalPluginInput } from "./plugin-loader.js";
import { handleChannelTurn, eventKnowledgeCollections } from "./channel-turn.js";
import type { ChannelTurnExecutionOptions, ChannelTurnInput } from "./channel-turn-contracts.js";
import { buildConsoleLiveSnapshot } from "./console-snapshot.js";
import { loadSandboxClock, sandboxDatabasePath } from "./sandbox-state.js";

export type StudioTaskModelAdapterFactory = (
  modelInstanceId: string,
  config: LlmProviderConfig
) => AgentModelAdapter | undefined;

export class Ai0DaemonRuntime {
  private closing?: Promise<void>;
  readonly channelUpstream: UpstreamModelClient;
  readonly channelFallbackModel?: string;
  private readonly attention = new Map<string, { channelId: string | null; switchedAt: number }>();
  private readonly revoked = new Map<string, AbortController>();
  private readonly capabilityTimer: ReturnType<typeof setInterval>;
  private readonly lastIntentEventIds = { live: new Map<string, string>(), sandbox: new Map<string, string>() };
  private readonly archiveLifetimes = { live: new AbortController(), sandbox: new AbortController() };

  constructor(
    private activeInstanceDir: string,
    readonly instancesRoot: string,
    readonly hostDir: string,
    private activeInstanceReady: boolean,
    private readonly hasExplicitLlmConfig: boolean,
    private readonly allowDeterministicSandbox: boolean,
    readonly ownerMasterToken: string,
    private liveStorage: CoordinatorStorageMutator,
    private currentSandboxStorage: CoordinatorStorageMutator,
    readonly sandboxDir: string,
    private archiveManager: InstanceArchiveManager,
    private liveRetriever: HybridMemoryRetriever,
    private sandboxRetriever: HybridMemoryRetriever,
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
    readonly modelRequests: Record<"live" | "sandbox", ModelRequestJournal<AgentStepManifest>>,
    private readonly hostModelConfig?: LlmProviderConfig,
    private readonly dialogueModelPackageId?: string,
    private readonly studioTaskModelAdapter?: StudioTaskModelAdapterFactory
  ) {
    this.channelUpstream = new UpstreamModelClient({ userAgent: AI0_OPENCODE_USER_AGENT, ...hostModelConfig });
    this.channelFallbackModel = hostModelConfig?.model;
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
    return this.targetSignal("live");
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
  get sandboxStorage(): CoordinatorStorageMutator {
    return this.currentSandboxStorage;
  }
  get hybridMemoryRetriever(): HybridMemoryRetriever {
    return this.liveRetriever;
  }
  get hardForgetEngine(): HardForgetEngine {
    return this.liveHardForget;
  }

  selectTarget(mode: "live" | "sandbox" = "live") {
    const sandbox = mode === "sandbox";
    const agent = sandbox ? this.sandboxAgent : this.liveAgent;
    return {
      target: sandbox ? "sandbox:console" as const : "live" as const,
      agent,
      coordinator: agent.coordinator,
      compiler: agent.blackboardCompiler,
      storage: sandbox ? this.sandboxStorage : this.liveStorage,
      retriever: sandbox ? this.sandboxRetriever : this.liveRetriever,
      clock: sandbox ? this.sandboxClock : this.virtualClock,
      extensions: sandbox ? this.sandboxExtensionHost : this.extensionHost
    };
  }

  emitTelemetry(
    track: AdminTelemetryTrack,
    payload: unknown,
    target: "live" | `sandbox:${string}` = "live",
    timestampMs = Date.now()
  ): void {
    const frame = this.adminServer.broadcastTelemetry(track, payload, target, timestampMs);
    this.mutableState.telemetryFrames.push(frame);
  }

  targetSignal(mode: "live" | "sandbox"): AbortSignal {
    return this.archiveLifetimes[mode].signal;
  }

  private resetTargetLifetime(mode: "live" | "sandbox"): void {
    this.archiveLifetimes[mode].abort();
    this.archiveLifetimes[mode] = new AbortController();
    this.modelRequests[mode].clear();
    this.lastIntentEventIds[mode].clear();
    this.selectTarget(mode).agent.clearSuspendedTurnCache();
    this.selectTarget(mode).agent.clearBackgroundSubagents();
  }

  beginLiveRollback(): void {
    this.archiveLifetimes.live.abort();
    this.modelRequests.live.clear();
    this.lastIntentEventIds.live.clear();
    this.liveAgent.clearSuspendedTurnCache();
    this.liveAgent.clearBackgroundSubagents();
  }

  createStudioTaskModelAdapter(modelInstanceId: string): AgentModelAdapter | undefined {
    const infrastructure = readHostInfrastructureConfig(this.hostDir);
    const hostChat = modelInstanceId ? undefined : resolveHostChatProvider(infrastructure, this.hostDir);
    const binding = modelInstanceId ? { modelInstanceId } : hostChat?.binding;
    const config = modelInstanceId ? resolveProviderConfig(infrastructure, binding, this.hostDir) : hostChat?.config;
    if (!binding || !config?.model) return;
    return this.studioTaskModelAdapter?.(binding.modelInstanceId, config) ??
      createUpstreamAgentAdapter(new UpstreamModelClient(config), config.model);
  }

  getContinuousStates(mode: "live" | "sandbox" = "live"): Record<string, number> {
    return (mode === "live" ? this.coordinator : this.sandboxCoordinator).getSnapshot().D2_CONTINUOUS_STATES.values;
  }

  generation(id: string, mode: "live" | "sandbox" = "live") {
    return this.pluginLoader.generation(this.selectTarget(mode).extensions, id);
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
    const { instanceProfiles } = ensureOrthogonalStores(layout.rootPath, this.hostDir);
    const profile =
      instanceProfiles.profiles.find((item) => item.id === instanceProfiles.defaultProfileId) ??
      instanceProfiles.profiles[0]!;
    const nextManager = new InstanceArchiveManager(layout.rootPath);
    const nextStorage = new CoordinatorStorageMutator(layout.instanceCoreDatabasePath);
    const previousStorage = this.liveStorage;
    const previousSandboxStorage = this.sandboxStorage;
    let nextSandboxStorage: CoordinatorStorageMutator | undefined;
    try {
      nextSandboxStorage = new CoordinatorStorageMutator(sandboxDatabasePath(this.hostDir, layout.rootPath));
      this.replaceLiveStorage(nextStorage);
      this.replaceSandboxStorage(nextSandboxStorage);
    } catch (error) {
      if (this.liveStorage === nextStorage) this.replaceLiveStorage(previousStorage);
      if (this.sandboxStorage === nextSandboxStorage) this.replaceSandboxStorage(previousSandboxStorage);
      nextStorage.close();
      nextSandboxStorage?.close();
      throw error;
    }
    this.resetTargetLifetime("live");
    this.resetTargetLifetime("sandbox");
    this.channelGateway.disconnectTarget("live");
    for (const controller of this.revoked.values()) controller.abort();
    this.revoked.clear();
    previousStorage.close();
    previousSandboxStorage.close();
    this.activeInstanceDir = layout.rootPath;
    this.activeInstanceReady = true;
    this.archiveManager = nextManager;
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
    const hostChat = resolveHostChatProvider(infrastructure, this.hostDir);
    const providerReady = Boolean(hostChat || this.hasExplicitLlmConfig || this.allowDeterministicSandbox);
    const instanceReady = this.hasActiveInstance;
    const manifest = instanceReady ? readInstanceArchiveConfig(this.instanceDir).manifest : undefined;
    const bindingValid = manifest
      ? Boolean(
          resolveInstanceTurnModelBinding(
            manifest,
            readInstanceProfileConfig(this.instanceDir, infrastructure, this.hostDir),
            infrastructure,
            this.hostDir
          ).consciousness ||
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
        defaultChatModel: hostChat?.config.model ?? null,
        defaultChatModelInstanceId: hostChat?.binding.modelInstanceId ?? null,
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
    const host = this.selectTarget(mode).extensions;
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
    const host = this.selectTarget(mode).extensions;
    this.pluginLoader.forceReload(id, host);
    this.revoke(id, mode);
    await this.refreshCapabilities();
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
    this.liveStorage = nextStorage;
    this.liveRetriever = new HybridMemoryRetriever(nextStorage);
    this.liveHardForget = new HardForgetEngine(nextStorage.sqlite);
    this.liveAgent.sessionGraph.reloadStorage();
    this.coordinator.restoreCheckpoint();
    this.coordinator.reconcileInterruptedWorkOnRestore();
    this.liveAgent.taskWorker.hydrateFromCoordinator();
    if (this.archiveLifetimes.live.signal.aborted) this.resetTargetLifetime("live");
  }

  private replaceSandboxStorage(nextStorage: CoordinatorStorageMutator): void {
    this.sandboxClock.restoreSandboxTimeline(loadSandboxClock(nextStorage, this.virtualClock.nowMs()));
    this.mutableState.virtualOffsetHours = (this.sandboxClock.nowMs() - this.virtualClock.nowMs()) / 3_600_000;
    this.currentSandboxStorage = nextStorage;
    this.sandboxRetriever = new HybridMemoryRetriever(nextStorage);
    this.sandboxAgent.sessionGraph.reloadStorage();
    this.sandboxCoordinator.restoreCheckpoint();
    this.sandboxCoordinator.reconcileInterruptedWorkOnRestore();
    this.sandboxAgent.taskWorker.hydrateFromCoordinator();
  }

  async runAgent(
    input: Omit<AgentOptions, "bindings" | "adapter" | "model" | "executeTool"> & {
      bindings?: Omit<AgentBindings, "host">;
      mode?: "live" | "sandbox";
      ownerSessionId?: string;
    }
  ) {
    const { mode = "live", ownerSessionId, bindings, onStep, ...options } = input;
    const agent = this.selectTarget(mode).agent;
    const trace = this.modelRequests[mode].lease();
    const signal = AbortSignal.any([options.signal, this.targetSignal(mode)]);
    let adapter;
    let modelInstanceId: string | undefined;
    if (!bindings?.modelPackageId) {
      const infrastructure = readHostInfrastructureConfig(this.hostDir);
      const hostChat = resolveHostChatProvider(infrastructure, this.hostDir);
      const config = hostChat?.config ?? this.hostModelConfig;
      if (!config?.model) throw new ProviderNotConfiguredError();
      modelInstanceId = hostChat?.binding.modelInstanceId;
      adapter = createUpstreamAgentAdapter(new UpstreamModelClient({ userAgent: AI0_OPENCODE_USER_AGENT, ...config }), config.model, { trace });
    }
    const scoped = await agent.runScopedTurn({
      runId: options.runId,
      ...(ownerSessionId ? { sessionId: ownerSessionId, principalId: "owner:local", principalTrust: "owner_verified" as const } : {}),
      inputs: options.inputs,
      projections: options.projections,
      signal,
      adapter,
      modelId: options.modelId,
      modelInstanceId,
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
        recordPreparedModelStep(trace, manifest, manifest.model.id, manifest.model.id);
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
    const agent = this.selectTarget(mode).agent;
    const lifetime = this.targetSignal(mode);
    const combinedSignal = signal
      ? AbortSignal.any([signal, lifetime])
      : lifetime;
    return agent.resumeSuspendedTurn(checkpointId, decision, combinedSignal, {
      resolveModelInstance: modelInstanceId => {
        const infrastructure = readHostInfrastructureConfig(this.hostDir);
        const config = resolveProviderConfig(infrastructure, { modelInstanceId }, this.hostDir);
        return config?.model ? createUpstreamAgentAdapter(new UpstreamModelClient(config), config.model) : undefined;
      }
    });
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

  handleChannelTurn(input: ChannelTurnInput, options: ChannelTurnExecutionOptions = {}) {
    return handleChannelTurn(this, {
      attention: this.attention,
      lastIntentEventId: this.lastIntentEventIds[input.mode ?? "live"],
      allowDeterministicSandbox: this.allowDeterministicSandbox,
      dialogueModelPackageId: this.dialogueModelPackageId
    }, input, options);
  }

  knowledgeSources(mode: "live" | "sandbox", eventId: string) {
    const storage = this.selectTarget(mode).storage;
    return turnKnowledgeSources(storage, eventId, eventKnowledgeCollections(this.instanceDir, storage, eventId));
  }

  commitDelivery(mode: "live" | "sandbox", eventId: string, status: "completed" | "interrupted", offset: number) {
    const { storage, coordinator } = this.selectTarget(mode);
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
    const mode = input.mode ?? "live";
    const { storage, target } = this.selectTarget(mode);
    const turnEventId = eventId ?? this.lastIntentEventIds[mode].get(input.intent_id);
    const trace = turnEventId ? storage.getDecisionTraceByEvent(turnEventId) : undefined;
    if (!turnEventId || !trace || trace.steps.step7_emitted_intent.intent_id !== input.intent_id) {
      throw new Error("UNKNOWN_TURN");
    }
    const length = Array.from(trace.steps.step7_emitted_intent.fallback_text).length;
    const receipt = this.commitDelivery(
      mode,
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
      target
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

  buildConsoleLiveSnapshot(mode: "live" | "sandbox" = "live"): Promise<ConsoleLiveSnapshot> {
    return buildConsoleLiveSnapshot(this, mode);
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.modelRequests.live.clear();
    this.modelRequests.sandbox.clear();
    clearInterval(this.capabilityTimer);
    this.archiveLifetimes.live.abort();
    this.archiveLifetimes.sandbox.abort();
    for (const controller of this.revoked.values()) controller.abort();
    this.liveAgent.stop();
    this.sandboxAgent.stop();
    this.duplexPeerBus.closeAll();
    this.closing = Promise.all([
      this.extensionHost.dispose(),
      this.sandboxExtensionHost.dispose(),
      ...this.compositions.map(composition => composition.dispose())
    ]).then(() => undefined);
    this.liveStorage.close();
    this.sandboxStorage.close();
    for (const forkStorage of this.mutableState.sandboxForks.values()) {
      forkStorage.close();
    }
    rmSync(this.sandboxDir, { recursive: true, force: true });
    return this.closing;
  }
}
