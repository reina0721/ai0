import { mountedCollectionIds } from "./knowledge-service.js";
import { listKnowledgeCollections } from "@kernelbrand/storage";
import { ExtensionComposition, ExtensionCoreHost } from "@kernelbrand/sdk";
import { harnessStorage } from "./harness-storage-ports.js";
import { migrateLegacySessionReplay } from "./legacy-session-replay.js";
import { workspaceInstructionGrant } from "./workspace-instruction-grant.js";
import { createUniversalAgent, HostScheduler } from "@kernelbrand/agent-runtime";
import { wakeScheduledTurn } from "./scheduled-turn.js";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { DataDirectorySettings, validateRuntimePaths } from "./data-directory-settings.js";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ChannelProtocolGateway,
  DuplexPeerBus,
  PrivilegedAdminServer
} from "@kernelbrand/gateway";
import { InteractionOpportunityPool } from "@kernelbrand/expression-core";
import {
  buildRegionBindingsFromProfile,
  ComputeQoSRouter,
  SleepConsolidationWorker,
  toComputeRouterConfig,
  VirtualClock,
  type CoordinatorDecisionTrace as KernelTurnTrace,
  type TargetInstance
} from "@kernelbrand/cognition-core";
import { ModelRequestJournal, type LlmProviderConfig } from "@kernelbrand/model-providers";
import type { AgentStepManifest } from "@kernelbrand/protocol";
import {
  CoordinatorStorageMutator,
  ensureOrthogonalStores,
  HardForgetEngine,
  HybridMemoryRetriever,
  initializeInstanceDirectory,
  InstanceArchiveManager,
  readConsoleStudioConfig,
  readInstanceArchiveConfig,
  writeInstanceProfileConfig
} from "@kernelbrand/storage";
import { renderEmbodiedPresentation } from "./embodied-presentation.js";
import { createRealAdminHandlers, type DaemonMutableState } from "./admin-handlers.js";
import { discoverInstanceDirectories } from "./studio-instance.js";
import { reconcileStudioTasks } from "./studio-tasks.js";
import { mountInstanceMemoryProvider } from "./instance-memory-provider.js";
import { mountKnowledgeTaskExecutor } from "./knowledge-task-executor.js";
import { RuntimePluginLoader } from "./plugin-loader.js";
import { KernelBrandDaemonRuntime, type StudioTaskModelAdapterFactory } from "./daemon-runtime.js";
import { loadSandboxClock, sandboxDatabasePath } from "./sandbox-state.js";
import { createArtifactStore, createCoordinatorStorage, createReadOnlyView, createContractArchiveLedger, createSessionGraphStorage, createStepJournalStorage, createIdempotencyStore } from "./runtime-storage-ports.js";

export interface DefaultDaemonOptions {
  dataDir?: string;
  projectRoot?: string;
  instanceDir?: string;
  instancesRoot?: string;
  ownerMasterToken?: string;
  targetInstance?: string;
  allowDeterministicSandbox?: boolean;
  capturePromptBodies?: boolean;
  dialogueModelPackageId?: string;
  studioTaskModelAdapter?: StudioTaskModelAdapterFactory;
  llmConfig?: LlmProviderConfig;
  extraPluginDirs?: readonly string[];
  builtinPluginsDir?: string;
  userPluginsDir?: string;
}

function targetInstanceOf(value = "live"): TargetInstance {
  if (value === "live" || /^sandbox:.+$/.test(value)) return value as TargetInstance;
  throw new TypeError("targetInstance must be 'live' or start with 'sandbox:'.");
}

export function createDefaultDaemonRuntime(options: DefaultDaemonOptions = {}): KernelBrandDaemonRuntime {
  const injectedRoot = options.dataDir ?? (options.instancesRoot ? resolve(options.instancesRoot) : options.instanceDir ? dirname(resolve(options.instanceDir)) : undefined);
  const directories = new DataDirectorySettings({ root: options.projectRoot }, injectedRoot);
  const paths = validateRuntimePaths(directories.activePath, directories.projectRoot, options);
  const { tempRoot } = paths;
  mkdirSync(tempRoot, { recursive: true, mode: 0o700 });
  const sandboxDir = mkdtempSync(join(tempRoot, "console-"));
  const openedStores: CoordinatorStorageMutator[] = [];
  try {
    return composeDaemonRuntime(options, directories, paths, sandboxDir, (path) => {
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
  directories: DataDirectorySettings,
  paths: ReturnType<typeof validateRuntimePaths>,
  sandboxDir: string,
  openStorage: (path: string) => CoordinatorStorageMutator
): KernelBrandDaemonRuntime {
  const { explicitInstance, instancesRoot, hostDir, userPluginsDir } = paths;
  const discovered = explicitInstance ? undefined : discoverInstanceDirectories(instancesRoot)[0];
  const instanceDir =
    explicitInstance ?? (discovered ? join(instancesRoot, discovered) : join(sandboxDir, "unawakened-placeholder.agent"));
  const allowDeterministicSandbox = options.allowDeterministicSandbox === true;
  const hasActiveInstance = Boolean(explicitInstance || discovered);
  const layout = initializeInstanceDirectory(instanceDir, hasActiveInstance ? {} : { displayName: "未实例化" });
  if (!hasActiveInstance) readConsoleStudioConfig(instanceDir, "未实例化");
  const initialOrthogonal = ensureOrthogonalStores(instanceDir, hostDir);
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

  const sandboxStorage = openStorage(hasActiveInstance
    ? sandboxDatabasePath(hostDir, instanceDir)
    : join(sandboxDir, "sandbox.sqlite"));
  if (hasActiveInstance) {
    const archiveInstanceId = readInstanceArchiveConfig(instanceDir).manifest.instance_id;
    migrateLegacySessionReplay(liveStorage, { archiveInstanceId, scopeInstanceId: instanceDir, target: "live", traceTarget: "live" });
    migrateLegacySessionReplay(sandboxStorage, { archiveInstanceId, scopeInstanceId: instanceDir, target: "sandbox", traceTarget: "sandbox:console" });
  }

  const instanceArchiveManager = new InstanceArchiveManager(instanceDir);
  const liveRetriever = new HybridMemoryRetriever(liveStorage);
  const liveHardForget = new HardForgetEngine(liveStorage.sqlite);
  const sandboxRetriever = new HybridMemoryRetriever(sandboxStorage);
  const sandboxClock = new VirtualClock({
    targetInstance: "sandbox:console",
    initialVirtualTsMs: virtualClock.nowMs()
  });
  sandboxClock.restoreSandboxTimeline(loadSandboxClock(sandboxStorage, virtualClock.nowMs()));

  let runtimeRef: KernelBrandDaemonRuntime | undefined;
  const getLiveStorage = () => runtimeRef?.storage ?? liveStorage;
  const getSandboxStorage = () => runtimeRef?.sandboxStorage ?? sandboxStorage;
  const schedulers = {
    live: new HostScheduler(() => getLiveStorage().scheduleStore(), (record, signal) => wakeScheduledTurn(runtimeRef!, "live", record, signal)),
    sandbox: new HostScheduler(() => getSandboxStorage().scheduleStore(), (record, signal) => wakeScheduledTurn(runtimeRef!, "sandbox", record, signal))
  };
  const coordinatorTraces: KernelTurnTrace[] = [];

  const extensionHost = new ExtensionCoreHost({
    contractArchiveLedger: createContractArchiveLedger(getLiveStorage, virtualClock)
  });
  const sandboxExtensionHost = new ExtensionCoreHost({
    contractArchiveLedger: createContractArchiveLedger(getSandboxStorage, sandboxClock)
  });

  const liveAgent = createUniversalAgent({
    hostScheduler: schedulers.live,
    host: extensionHost,
    clock: virtualClock,
    enableIntrinsicTools: true,
    toolScopeIdentity: () => ({ instanceId: runtimeRef?.instanceDir ?? instanceDir, target: "live" }),
    toolScopeLifetime: () => runtimeRef?.targetSignal("live"),
    ...harnessStorage(getLiveStorage),
    contextRole: workspaceInstructionGrant(extensionHost),
    artifactStore: createArtifactStore(getLiveStorage),
    coordinatorStorage: createCoordinatorStorage(getLiveStorage, coordinatorTraces),
    sessionStorage: createSessionGraphStorage(getLiveStorage),
    stepJournal: createStepJournalStorage(getLiveStorage, virtualClock),
    idempotencyStore: createIdempotencyStore(getLiveStorage, virtualClock)
  });

  const sandboxAgent = createUniversalAgent({
    hostScheduler: schedulers.sandbox,
    host: sandboxExtensionHost,
    clock: sandboxClock,
    enableIntrinsicTools: true,
    toolScopeIdentity: () => ({ instanceId: runtimeRef?.instanceDir ?? instanceDir, target: "sandbox" }),
    toolScopeLifetime: () => runtimeRef?.targetSignal("sandbox"),
    ...harnessStorage(getSandboxStorage),
    contextRole: workspaceInstructionGrant(sandboxExtensionHost),
    artifactStore: createArtifactStore(getSandboxStorage),
    coordinatorStorage: createCoordinatorStorage(getSandboxStorage, coordinatorTraces),
    sessionStorage: createSessionGraphStorage(getSandboxStorage),
    stepJournal: createStepJournalStorage(getSandboxStorage, sandboxClock),
    idempotencyStore: createIdempotencyStore(getSandboxStorage, sandboxClock)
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
  if (sandboxAgent.coordinator.reconcileInterruptedWorkOnRestore().length > 0) {
    sandboxAgent.taskWorker.hydrateFromCoordinator();
  }

  const repoPluginsRoot = resolve(
    options.builtinPluginsDir ?? fileURLToPath(new URL("../../../plugins", import.meta.url))
  );
  const bundledSkillsDir = join(repoPluginsRoot, "skills-and-mcp");
  const pluginLoader = new RuntimePluginLoader({
    instanceDir,
    ...(options.builtinPluginsDir ? { builtinPluginsDir: options.builtinPluginsDir } : {}),
    userPluginsDir,
    ...(options.extraPluginDirs ? { extraPluginDirs: options.extraPluginDirs } : {})
  });
  const compositions = [new ExtensionComposition(), new ExtensionComposition()];

  const computeRouter = new ComputeQoSRouter(
    toComputeRouterConfig(buildRegionBindingsFromProfile(initialDefaultProfile))
  );
  const opportunityPool = new InteractionOpportunityPool(virtualClock);
  const sandboxOpportunityPool = new InteractionOpportunityPool(sandboxClock);
  const ownerMasterToken = options.ownerMasterToken ?? randomBytes(32).toString("base64url");
  const consoleSessionToken = randomBytes(32).toString("base64url");
  if (!ownerMasterToken) throw new TypeError("ownerMasterToken must not be empty.");

  const mutableState: DaemonMutableState = {
    virtualOffsetHours: (sandboxClock.nowMs() - virtualClock.nowMs()) / 3_600_000,
    debounceWindowMs: initialDefaultProfile.conversationGate.debounceMs,
    sandboxDebounceWindowMs: initialDefaultProfile.conversationGate.debounceMs,
    scheduleAnchors: [
      { hour: 8, energy: 0.8 },
      { hour: 14, energy: 1.0 },
      { hour: 23, energy: 0.32 }
    ],
    telemetryFrames: [],
    sandboxForks: new Map()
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
    validateHandshake: (claims) => {
      if (!runtimeRef || (!runtimeRef.hasActiveInstance && (claims.target ?? "live") === "live")) {
        throw new Error("INSTANCE_NOT_AWAKENED");
      }
      if (claims.instance_id && claims.instance_id !== readInstanceArchiveConfig(runtimeRef.instanceDir).manifest.instance_id) {
        throw new Error("INSTANCE_MISMATCH");
      }
      if (claims.plugin_id && claims.generation !== runtimeRef.generation(claims.plugin_id, claims.target)) {
        throw new Error("PLUGIN_REMOVED");
      }
    },
    onCommittedPerception: async (peer, batch, envelope) => {
      if (!runtimeRef) return;
      await runtimeRef.handleChannelTurn({
        channel_id: peer.channelId,
        principalId: peer.principalId,
        audience_scope: envelope.audience_scope,
        venue_type: peer.venueType,
        mode: peer.target,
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

  const adminServer = new PrivilegedAdminServer({
    ownerToken: ownerMasterToken,
    consoleSessionToken,
    handlers: createRealAdminHandlers(() => {
      if (!runtimeRef) throw new Error("Daemon admin handlers are not initialized.");
      return runtimeRef;
    }, { opportunities: { live: opportunityPool, sandbox: sandboxOpportunityPool } })
  });
  adminServer.subscribeTelemetry((frame) => {
    if (mutableState.telemetryFrames.at(-1)?.sequence !== frame.sequence) {
      mutableState.telemetryFrames.push(frame);
      if (mutableState.telemetryFrames.length > 400) mutableState.telemetryFrames.shift();
    }
  });

  runtimeRef = new KernelBrandDaemonRuntime(
    instanceDir,
    directories,
    instancesRoot,
    hostDir,
    hasActiveInstance,
    Boolean(options.llmConfig),
    allowDeterministicSandbox,
    ownerMasterToken,
    consoleSessionToken,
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
      live: new ModelRequestJournal<AgentStepManifest>({ captureBodies: options.capturePromptBodies, now: Date.now }),
      sandbox: new ModelRequestJournal<AgentStepManifest>({ captureBodies: options.capturePromptBodies, now: Date.now })
    },
    options.llmConfig,
    options.dialogueModelPackageId,
    options.studioTaskModelAdapter
  );

  runtimeRef.attachHostSchedulers(schedulers);
  mountKnowledgeTaskExecutor(extensionHost, runtimeRef);
  mountInstanceMemoryProvider(extensionHost, () => runtimeRef!.hybridMemoryRetriever, virtualClock);
  mountInstanceMemoryProvider(sandboxExtensionHost, () => runtimeRef!.selectTarget("sandbox").retriever, sandboxClock);
  if (hasActiveInstance) reconcileStudioTasks(runtimeRef);
  return runtimeRef;
}
