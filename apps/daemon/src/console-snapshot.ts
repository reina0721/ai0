import { profileMounts } from "./knowledge-service.js";
import { listKnowledgeCollections } from "@kernelbrand/storage";
import { join } from "node:path";
import type { ConsoleLiveSnapshot } from "@kernelbrand/console-webui";
import {
  ensureOrthogonalStores,
  isTaskExecutionApproved,
  listAgentSkills,
  listHostBlueprints,
  listHostCharacterCards,
  readConsoleStudioConfig,
  readInstanceArchiveConfig
} from "@kernelbrand/storage";
import { readRedactionLedgerCount } from "./admin-handler-context.js";
import { buildConversationsList } from "./studio-conversations.js";
import { readStudioSearchReceipt, reconcileStudioTasks } from "./studio-tasks.js";
import { projectContinuousState } from "./state-observation.js";
import { projectModelUsages } from "./provider-model-usage.js";
import { hostProviderTemplates } from "./host-provider-presets.js";
import type { KernelBrandDaemonRuntime } from "./daemon-runtime.js";

export async function buildConsoleLiveSnapshot(runtime: KernelBrandDaemonRuntime, mode: "live" | "sandbox" = "live"): Promise<ConsoleLiveSnapshot> {
  const lifetime = runtime.targetSignal(mode);
  lifetime.throwIfAborted();
  if (mode === "live" && runtime.hasActiveInstance) reconcileStudioTasks(runtime);
  await runtime.refreshCapabilities();
  if (lifetime.aborted) return runtime.buildConsoleLiveSnapshot(mode);
  const isSandbox = mode === "sandbox";
  const { storage, clock, agent, coordinator, compiler, extensions: extHost } = runtime.selectTarget(mode);
  const snapshot = coordinator.getSnapshot();
  const archiveConfig = readInstanceArchiveConfig(runtime.instanceDir);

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

  const redactionCount = isSandbox ? 0 : await readRedactionLedgerCount(runtime.instanceDir);
  if (lifetime.aborted || (!isSandbox && storage !== runtime.storage)) return runtime.buildConsoleLiveSnapshot(mode);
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

  const telemetryEntries: ConsoleLiveSnapshot["telemetryEntries"] = runtime.mutableState.telemetryFrames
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

  const { infrastructure, instanceProfiles } = ensureOrthogonalStores(runtime.instanceDir, runtime.hostDir);
  const profiles = instanceProfiles.profiles.map((p) => ({
    ...p,
    knowledgeCollectionIds: profileMounts(storage, p, collectionIds)
  }));
  const mountedCollections = new Set(profiles.flatMap((p) => p.knowledgeCollectionIds));
  const { sourceUsages: providerUsages, modelUsages } = projectModelUsages(runtime, infrastructure);
  const skills = listAgentSkills(runtime.instanceDir, runtime.bundledSkillsDir);
  const studioConfig = readConsoleStudioConfig(runtime.instanceDir, archiveConfig.identity.display_name);
  const inactive = !isSandbox && !runtime.hasActiveInstance;

  for (const plugin of runtime.pluginLoader.listPlugins()) {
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
  const connections = runtime.channelGateway.listConnections(mode);
  const conversations = buildConversationsList(storage, instanceProfiles);
  const availableInstances = inactive ? [] : runtime.listAgentInstances();
  const observedState = await projectContinuousState(extHost, snapshot.D2_CONTINUOUS_STATES.values, studioConfig.agentStudio.scheduleAnchors);
  if (lifetime.aborted || (!isSandbox && storage !== runtime.storage)) return runtime.buildConsoleLiveSnapshot(mode);

  return {
    hasActiveInstance: runtime.hasActiveInstance,
    readiness: runtime.computeReadiness(),
    hostBlueprints: listHostBlueprints(runtime.hostDir).map(({ blueprintId, blueprint }) => ({
      blueprintId,
      name: blueprint.display_name,
      description: blueprint.description,
      creator: blueprint.author || undefined,
      tags: blueprint.tags
    })),
    hostCards: listHostCharacterCards(runtime.hostDir).map(({ cardId, card }) => ({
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
    instanceDir: inactive ? "" : runtime.instanceDir,
    targetInstance: isSandbox ? "sandbox:console" : "live",
    stateRev: snapshot.state_rev,
    virtualTsMs: clock.nowMs(),
    virtualOffsetHours: isSandbox ? runtime.mutableState.virtualOffsetHours : 0,
    capabilityRevision: runtime.pluginLoader.revision,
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
    computeEnergy: observedState.computeEnergy,
    scheduleEnergy: observedState.scheduleEnergy,
    stateValence: observedState.stateValence,
    socialLonging: observedState.socialLonging,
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
    extensions: runtime.pluginLoader.listPlugins().map((plugin) => {
      const id = plugin.manifest.extension_id;
      const mounted = extHost.getPackage(id);
      const cfgState = runtime.pluginLoader.getPluginConfig(extHost, id);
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
        uiSlots: runtime.pluginLoader.uiSlotsFor(plugin, extHost),
        missingAssets: plugin.missingAssets,
        generation: runtime.generation(id, mode),
        activationError: runtime.pluginLoader.activationError(extHost, id),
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
    homeostasisSamples: observedState.samples,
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
              searchReceipt: isSandbox ? undefined : readStudioSearchReceipt(runtime, task),
              approvalCurrent: isTaskExecutionApproved(
                task,
                studioConfig.agency.subAgents.find((sub) => sub.id === task.subAgentId)
              )
            }))
          }
        },
    infrastructure,
    providerTemplates: hostProviderTemplates,
    instanceProfiles: { ...instanceProfiles, profiles },
    providerUsages,
    modelUsages,
    skills,
    conversations,
    availableInstances,
    narrativeText: inactive ? undefined : archiveConfig.narrative
  };
}
