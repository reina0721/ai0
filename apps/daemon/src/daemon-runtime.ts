import { countDeliveredSources, turnKnowledgeSources } from "@kernelbrand/storage";
import { canonicalSkillWorkspace, discoverDirectorySkills, ExtensionComposition, ExtensionCoreHost, parseWorkspaceSkillGrants, preferSkillRecords } from "@kernelbrand/sdk";
import { SuspendedTurnCheckpointFormatError, SuspendedTurnDependencyError, type ComposedAgentRuntime, type HostScheduler } from "@kernelbrand/agent-runtime";
import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ConsoleLiveSnapshot } from "@kernelbrand/console-webui";
import { ChannelProtocolGateway, DuplexPeerBus, PrivilegedAdminServer, type AdminTelemetryTrack } from "@kernelbrand/gateway";
import {
  AuthoritativeStateCoordinator,
  buildRegionBindingsFromProfile,
  ComputeQoSRouter,
  SleepConsolidationWorker,
  toComputeRouterConfig,
  VirtualClock,
  type CoordinatorDecisionTrace as KernelTurnTrace
} from "@kernelbrand/cognition-core";
import { computeToolInputDigest, SuspendedTurnDecisionError, type AgentBindings, type AgentOptions } from "@kernelbrand/agent-core";
import {
  ProviderNotConfiguredError,
  UpstreamModelClient,
  type LlmProviderConfig,
  type ModelRequestJournal
} from "@kernelbrand/model-providers";
import { AgentUserQuestionsSchema, sameAgentToolScope, SuspendedTurnRecoveryContextSchema, validateAgentUserQuestionAnswers, type AgentModelAdapter, type AgentStepManifest, type ApprovalResumeDecision, type DeploymentReadinessReport } from "@kernelbrand/protocol";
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
} from "@kernelbrand/storage";
import { type DaemonMutableState } from "./admin-handlers.js";
import { listAvailableAgentInstances } from "./studio-instance.js";
import { ChannelRequestPreview } from "./channel-inference.js";
import { resolveHostChatProvider, resolveProviderConfig } from "./runtime-provider.js";
import { KERNELBRAND_OPENCODE_USER_AGENT } from "./host-provider-presets.js";
import { activeApprovalInstanceId, SuspendedDecisionNotFoundError } from "./pending-approvals.js";
import { createUpstreamAgentAdapter, recordPreparedModelStep, tracePreparedRequest } from "./upstream-agent-adapter.js";
import { RuntimePluginLoader, type InstallExternalPluginInput } from "./plugin-loader.js";
import { handleChannelTurn, eventKnowledgeCollections } from "./channel-turn.js";
import { migrateLegacySessionReplay } from "./legacy-session-replay.js";
import { ChannelTurnSuspended, type ChannelTurnExecutionOptions, type ChannelTurnInput } from "./channel-turn-contracts.js";
import { buildConsoleLiveSnapshot } from "./console-snapshot.js";
import { loadSandboxClock, sandboxDatabasePath } from "./sandbox-state.js";

export type StudioTaskModelAdapterFactory = (
  modelInstanceId: string,
  config: LlmProviderConfig
) => AgentModelAdapter | undefined;

function suspendedDecisionKey(decision: ApprovalResumeDecision): string {
  if (decision.action !== "answer_questions") return computeToolInputDigest(decision);
  return computeToolInputDigest({ ...decision, answers: decision.answers.map(answer => ({ ...answer, selected: [...answer.selected].sort() }))
    .sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0) });
}

export class KernelBrandDaemonRuntime {
  private hostSchedulers?: Readonly<Record<"live" | "sandbox", HostScheduler>>;
  private closing?: Promise<void>;
  readonly channelUpstream: UpstreamModelClient;
  readonly channelFallbackModel?: string;
  private readonly attention = new Map<string, { channelId: string | null; switchedAt: number }>();
  private readonly suspendedResponses = new WeakMap<CoordinatorStorageMutator, Map<string, { decisionKey: string; response: Promise<unknown> }>>();
  private readonly revoked = new Map<string, AbortController>();
  private readonly capabilityTimer: ReturnType<typeof setInterval>;
  private readonly lastIntentEventIds = { live: new Map<string, string>(), sandbox: new Map<string, string>() };
  private readonly archiveLifetimes = { live: new AbortController(), sandbox: new AbortController() };

  constructor(
    private activeInstanceDir: string,
    readonly dataDirectories: import("./data-directory-settings.js").DataDirectorySettings,
    readonly instancesRoot: string,
    readonly hostDir: string,
    private activeInstanceReady: boolean,
    private readonly hasExplicitLlmConfig: boolean,
    private readonly allowDeterministicSandbox: boolean,
    readonly ownerMasterToken: string,
    readonly consoleSessionToken: string,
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
    this.channelUpstream = new UpstreamModelClient({ userAgent: KERNELBRAND_OPENCODE_USER_AGENT, ...hostModelConfig });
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
    this.hostSchedulers?.live.pause();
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
      this.replaceLiveStorage(nextStorage, layout.rootPath);
      this.replaceSandboxStorage(nextSandboxStorage, layout.rootPath);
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
      if (extId === "builtin.workspace-tools" || (entry.config_values && Object.keys(entry.config_values).length > 0)) {
        this.pluginLoader.seedPersistedConfig(this.extensionHost, extId, entry.config_values ?? {});
        this.pluginLoader.seedPersistedConfig(this.sandboxExtensionHost, extId, entry.config_values ?? {});
      }
    }
    const workspaceConfig = this.pluginLoader.getPluginConfig(this.extensionHost, "builtin.workspace-tools").config;
    let workspaceRoot: string | undefined;
    try {
      if (typeof workspaceConfig.workspace_root === "string" && workspaceConfig.workspace_root.trim()) {
        workspaceRoot = canonicalSkillWorkspace(workspaceConfig.workspace_root.trim());
      }
    } catch { /* An unavailable root contributes no project skills. */ }
    let workspaceSkillGrants: ReturnType<typeof parseWorkspaceSkillGrants> | undefined;
    try {
      if (workspaceRoot && typeof workspaceConfig.workspace_skill_grants_json === "string" && workspaceConfig.workspace_skill_grants_json.trim()) {
        const grant: unknown = JSON.parse(workspaceConfig.workspace_skill_grants_json);
        if (grant && typeof grant === "object" && "root" in grant && grant.root === workspaceRoot && "skills" in grant) {
          workspaceSkillGrants = parseWorkspaceSkillGrants(JSON.stringify(grant.skills));
        }
      }
    } catch { /* Malformed grants confer no trust. */ }
    this.pluginLoader.reload(overrides, {
      servers: readHostInfrastructureConfig(this.hostDir).mcpServers,
      skills: [
        ...preferSkillRecords(discoverDirectorySkills({ workspaceRoot, workspaceSkillGrants })),
        ...listAgentSkills(this.instanceDir, this.bundledSkillsDir)
      ],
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
        workspaceSkillRoot: workspaceRoot,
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
      const persisted = { ...config };
      if (id === "builtin.workspace-tools") {
        const current = this.pluginLoader.getPluginConfig(host, id).config;
        persisted.command_timeout_ms = current.command_timeout_ms;
        persisted.command_default_timeout_ms = current.command_default_timeout_ms;
      }
      writeExtensionRuntimeConfig(this.instanceDir, id, persisted, {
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

  replaceLiveStorage(nextStorage: CoordinatorStorageMutator, instanceDir = this.instanceDir): void {
    const archiveInstanceId = readInstanceArchiveConfig(instanceDir).manifest.instance_id;
    migrateLegacySessionReplay(nextStorage, { archiveInstanceId, scopeInstanceId: instanceDir, target: "live", traceTarget: "live" });
    this.hostSchedulers?.live.pause();
    this.liveStorage = nextStorage;
    this.liveRetriever = new HybridMemoryRetriever(nextStorage);
    this.liveHardForget = new HardForgetEngine(nextStorage.sqlite);
    this.liveAgent.sessionGraph.reloadStorage();
    this.coordinator.restoreCheckpoint();
    this.coordinator.reconcileInterruptedWorkOnRestore();
    this.liveAgent.taskWorker.hydrateFromCoordinator();
    if (this.archiveLifetimes.live.signal.aborted) this.resetTargetLifetime("live");
    this.hostSchedulers?.live.start();
  }

  private replaceSandboxStorage(nextStorage: CoordinatorStorageMutator, instanceDir = this.instanceDir): void {
    const archiveInstanceId = readInstanceArchiveConfig(instanceDir).manifest.instance_id;
    migrateLegacySessionReplay(nextStorage, { archiveInstanceId, scopeInstanceId: instanceDir, target: "sandbox", traceTarget: "sandbox:console" });
    this.hostSchedulers?.sandbox.pause();
    this.sandboxClock.restoreSandboxTimeline(loadSandboxClock(nextStorage, this.virtualClock.nowMs()));
    this.mutableState.virtualOffsetHours = (this.sandboxClock.nowMs() - this.virtualClock.nowMs()) / 3_600_000;
    this.currentSandboxStorage = nextStorage;
    this.sandboxRetriever = new HybridMemoryRetriever(nextStorage);
    this.sandboxAgent.sessionGraph.reloadStorage();
    this.sandboxCoordinator.restoreCheckpoint();
    this.sandboxCoordinator.reconcileInterruptedWorkOnRestore();
    this.sandboxAgent.taskWorker.hydrateFromCoordinator();
    this.hostSchedulers?.sandbox.start();
  }

  attachHostSchedulers(schedulers: Readonly<Record<"live" | "sandbox", HostScheduler>>): void {
    this.hostSchedulers = schedulers;
    for (const scheduler of Object.values(schedulers)) scheduler.start();
  }

  getHostScheduler(mode: "live" | "sandbox"): HostScheduler | undefined { return this.hostSchedulers?.[mode]; }

  async runAgent(
    input: Omit<AgentOptions, "bindings" | "adapter" | "model" | "executeTool"> & {
      bindings?: Omit<AgentBindings, "host">;
      mode?: "live" | "sandbox";
      ownerSessionId?: string;
      enableUserQuestions?: boolean;
      userText?: string;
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
      adapter = createUpstreamAgentAdapter(new UpstreamModelClient({ userAgent: KERNELBRAND_OPENCODE_USER_AGENT, ...config }), config.model, { trace });
    }
    const studioBudget = readConsoleStudioConfig(this.instanceDir).agentStudio.maxRunTokens;
    const maxRunTokens = studioBudget === undefined ? options.maxRunTokens : Math.min(options.maxRunTokens ?? studioBudget, studioBudget);
    const scoped = await agent.runScopedTurn({
      runId: options.runId,
      ...(ownerSessionId ? { sessionId: ownerSessionId, principalId: "owner:local", principalTrust: "owner_verified" as const } : {}),
      inputs: options.inputs,
      userText: options.userText,
      history: ownerSessionId && agent.sessionGraph.getSession(ownerSessionId)?.channelId === "channel.headless"
        ? agent.getSessionReplay(agent.createToolScope({
          sessionId: ownerSessionId, principalId: "owner:local", principalTrust: "owner_verified",
          audience: bindings?.audience ?? "only_owner"
        }))
        : options.history,
      projections: options.projections,
      signal,
      adapter,
      modelId: options.modelId,
      modelInstanceId,
      enableUserQuestions: options.enableUserQuestions,
      modelPackageId: bindings?.modelPackageId,
      manualPackageIds: bindings?.manualPackageIds,
      audienceScope: bindings?.audience,
      taintLevel: bindings?.initialTaint,
      allowsTool: bindings?.allowsTool,
      checkToolApproval: bindings?.checkToolApproval,
      profile: options.profile,
      maxSteps: options.maxSteps, maxRunTokens,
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
    const { agent, storage } = this.selectTarget(mode);
    const instanceId = activeApprovalInstanceId(this);
    const responder = "owner:local";
    const audience = "only_owner";
    const decisionKey = suspendedDecisionKey(decision);
    const expectSameDecision = (saved: string) => {
      if (suspendedDecisionKey(JSON.parse(saved)) !== decisionKey) {
        throw new SuspendedTurnDecisionError("This suspended interaction already has a different decision");
      }
    };
    const receipt = storage.getSuspendedDecisionReceipt(checkpointId, instanceId, mode, responder, audience);
    if (receipt) {
      const origin = storage.getEventById(receipt.source_event_id);
      if ((origin && (origin.redacted_at_ts_ms != null || JSON.parse(origin.payload_json).channel_process_redacted ||
        origin.principal_id !== receipt.source_principal || origin.audience_scope !== receipt.source_audience ||
        origin.source_channel_id !== receipt.source_channel_id)) || (!origin && receipt.source_event_id.startsWith("evt_channel_"))) {
        throw new SuspendedDecisionNotFoundError("Suspended turn source is unavailable");
      }
      expectSameDecision(receipt.decision_json);
      return JSON.parse(receipt.result_json) as unknown;
    }
    const pending = this.suspendedResponses.get(storage) ?? new Map<string, { decisionKey: string; response: Promise<unknown> }>();
    const inFlight = pending.get(checkpointId);
    if (inFlight) {
      if (inFlight.decisionKey !== decisionKey) throw new SuspendedTurnDecisionError("This suspended interaction already has a different decision");
      return inFlight.response;
    }
    const saved = storage.getSuspendedTurnCheckpointJson(checkpointId);
    if (!saved) throw new SuspendedDecisionNotFoundError("Suspended interaction was not found");
    let metadata: { recoveryContext?: unknown };
    try { metadata = JSON.parse(saved); }
    catch { throw new SuspendedTurnCheckpointFormatError(checkpointId); }
    const context = SuspendedTurnRecoveryContextSchema.safeParse(metadata?.recoveryContext);
    if (!context.success) throw new SuspendedTurnCheckpointFormatError(checkpointId);
    const source = context.data.observation;
    if (context.data.toolScope && !sameAgentToolScope(context.data.toolScope, agent.createToolScope({
      sessionId: context.data.sessionId, principalId: source.principalId, principalTrust: source.principalTrust, audience: source.audienceScope
    }))) throw new SuspendedDecisionNotFoundError("Suspended interaction belongs to another scope");
    const claimed = storage.getSuspendedTurnDecisionJson(checkpointId);
    if (claimed) expectSameDecision(claimed);
    const stableDecision = claimed ? JSON.parse(claimed) as ApprovalResumeDecision : decision;
    const response = this.applySuspendedDecision(checkpointId, stableDecision, mode, signal).then(result => {
      storage.runInTransaction(() => {
        if (context.data.scoped?.channelRun) {
          const origin = storage.getEventById(source.eventId);
          if (!origin || origin.redacted_at_ts_ms != null || JSON.parse(origin.payload_json).channel_process_redacted) {
            throw new SuspendedDecisionNotFoundError("Suspended turn source is unavailable");
          }
        }
        storage.saveSuspendedDecisionReceipt({
          checkpoint_id: checkpointId, instance_id: instanceId, target_mode: mode, responder_id: responder, response_audience: audience,
          source_event_id: source.eventId, source_channel_id: source.channelId, source_principal: source.principalId, source_audience: source.audienceScope,
          decision_json: storage.getSuspendedTurnDecisionJson(checkpointId) ?? JSON.stringify(stableDecision), result_json: JSON.stringify(result)
        });
        if (context.data.scoped?.channelRun) storage.clearChannelSuspension(source.eventId, checkpointId);
        storage.deleteSuspendedTurnCheckpointJson(checkpointId);
      });
      return result;
    });
    pending.set(checkpointId, { decisionKey, response });
    this.suspendedResponses.set(storage, pending);
    try { return await response; }
    finally { pending.delete(checkpointId); }
  }

  private async applySuspendedDecision(
    checkpointId: string,
    decision: ApprovalResumeDecision,
    mode: "live" | "sandbox",
    signal?: AbortSignal
  ) {
    const { agent, storage } = this.selectTarget(mode);
    const lifetime = this.targetSignal(mode);
    const combinedSignal = signal
      ? AbortSignal.any([signal, lifetime])
      : lifetime;
    const saved = storage.getSuspendedTurnCheckpointJson(checkpointId);
    let payloadValue: { runId?: unknown; recoveryContext?: unknown; suspensionKind?: unknown; questions?: unknown } | undefined;
    try { payloadValue = saved ? JSON.parse(saved) : undefined; }
    catch { throw new SuspendedTurnCheckpointFormatError(checkpointId); }
    const recovery = payloadValue && SuspendedTurnRecoveryContextSchema.safeParse(payloadValue.recoveryContext);
    if (recovery && recovery.success && recovery.data.scoped?.channelRun) {
      const { observation } = recovery.data;
      if ((payloadValue?.suspensionKind === "user_question") !== (decision.action === "answer_questions")) {
        throw new SuspendedTurnDecisionError("Decision does not match the suspended interaction");
      }
      if (decision.action === "answer_questions") {
        try {
          decision = { action: "answer_questions", answers: validateAgentUserQuestionAnswers(AgentUserQuestionsSchema.parse(payloadValue?.questions), decision.answers) };
        } catch (error) {
          throw new SuspendedTurnDecisionError(error instanceof Error ? error.message : String(error));
        }
      }
      const event = storage.getEventById(observation.eventId);
      const payload = event && JSON.parse(event.payload_json);
      if (!event || event.redacted_at_ts_ms != null || payload.channel_process_redacted ||
        event.principal_id !== observation.principalId ||
        event.audience_scope !== observation.audienceScope || event.source_channel_id !== observation.channelId) {
        throw new SuspendedTurnDependencyError("The original channel run is unavailable");
      }
      const existing = storage.getDecisionTraceByEvent(event.event_id);
      if (existing) {
        return { eventId: event.event_id, status: "finished" as const };
      }
      const currentCheckpointId = payload.channel_suspension?.checkpointId;
      if (currentCheckpointId !== checkpointId) {
        const next = typeof currentCheckpointId === "string" && storage.getSuspendedTurnCheckpointJson(currentCheckpointId);
        if (next && payloadValue?.runId === JSON.parse(next).runId && storage.getSuspendedTurnDecisionJson(checkpointId)) {
          return { eventId: event.event_id, status: "suspended_for_approval" as const, checkpointId: currentCheckpointId };
        }
        throw new SuspendedTurnDependencyError("The original suspended channel run is unavailable");
      }
      try {
        const turn = await this.handleChannelTurn({ mode, channel_id: event.source_channel_id, text: event.summary_text,
          principalId: event.principal_id, audience_scope: event.audience_scope,
          thread: typeof payload.thread === "string" ? payload.thread : undefined,
          venue_type: event.venue_type === "internal_background" ? undefined : event.venue_type, modality: event.modality }, {
          eventId: event.event_id, signal: combinedSignal, enableUserQuestions: true, deferDeliveryReceipt: true,
          enableOwnerWorkspaceTools: payload.owner_workspace_tools_admitted === true,
          resume: { checkpointId, decision }
        });
        storage.runInTransaction(() => {
          const process = storage.getChannelRunProcess(event.event_id);
          storage.saveChannelRunProcess(event.event_id, { ...process,
            stages: [...(process?.stages ?? []), { stage: "committed" }, { stage: "delivering" }],
            provider: turn.provider, usage: turn.usage, turnUsage:turn.turnUsage, usageCoverage:turn.usageCoverage, budgetExceeded:turn.budgetExceeded, deliverables:turn.deliverables });
        });
        return { eventId: event.event_id, status: "finished" as const };
      } catch (error) {
        if (!(error instanceof ChannelTurnSuspended)) throw error;
        return { eventId: event.event_id, status: "suspended_for_approval" as const, checkpointId: error.checkpoint.checkpointId };
      }
    }
    return agent.resumeSuspendedTurn(checkpointId, decision, combinedSignal, {
      retainSuspendedCheckpoint: true,
      resolveModelInstance: modelInstanceId => {
        const infrastructure = readHostInfrastructureConfig(this.hostDir);
        const config = resolveProviderConfig(infrastructure, { modelInstanceId }, this.hostDir);
        return config?.model ? createUpstreamAgentAdapter(new UpstreamModelClient(config), config.model) : undefined;
      }
    });
  }

  async previewChannelRequest(
    input: Parameters<KernelBrandDaemonRuntime["handleChannelTurn"]>[0],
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
    const schedulers = Object.values(this.hostSchedulers ?? {});
    const needsDrain = this.liveAgent.hasPendingSubagents() || this.sandboxAgent.hasPendingSubagents() ||
      schedulers.some(scheduler => scheduler.hasPendingDispatch());
    const closeStorage = () => {
      this.liveStorage.close();
      this.sandboxStorage.close();
      for (const forkStorage of this.mutableState.sandboxForks.values()) forkStorage.close();
      rmSync(this.sandboxDir, { recursive: true, force: true });
    };
    this.closing = Promise.allSettled([
      ...schedulers.map(scheduler => scheduler.stop()),
      this.liveAgent.drainSubagents(),
      this.sandboxAgent.drainSubagents(),
      this.extensionHost.dispose(),
      this.sandboxExtensionHost.dispose(),
      ...this.compositions.map(composition => composition.dispose())
    ]).then(results => {
      const failed = results.find(result => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
    });
    if (needsDrain) this.closing = this.closing.finally(closeStorage);
    else closeStorage();
    return this.closing;
  }
}
