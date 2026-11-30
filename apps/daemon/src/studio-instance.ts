import { allowedCollections, importKnowledge, searchKnowledge } from "./knowledge-service.js";
import { prepareKnowledgeLibrary } from "@kernelbrand/storage";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  exportInstanceToCharacterCardV3,
  getHostCharacterCard,
  instantiateAgentFromBlueprint,
  readConsoleStudioConfig,
  readInstanceProfileConfig,
  type InstanceConsoleStudioConfig
} from "@kernelbrand/storage";
import { blueprintFromCharacterCardV3, projectCharacterIdentity, type CharacterCardInput } from "@kernelbrand/sdk/character-card";
import { bundlePrivacyScrubbedCreatorAsset, decodeProfileCard } from "./asset-bundler.js";
import type { KernelBrandDaemonRuntime } from "./index.js";
import { LifecycleRequestError } from "./instance-lifecycle.js";
import { updateStudioConfig } from "./studio-config.js";

export function discoverInstanceDirectories(instancesRoot: string): string[] {
  if (!existsSync(instancesRoot)) return [];
  return readdirSync(instancesRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.endsWith(".agent"))
    .map((entry) => entry.name)
    .sort();
}

export function listAvailableAgentInstances(
  instancesRootOrActiveDir: string,
  hasActiveInstance = true
): Array<{
  id: string;
  name: string;
  role: string;
  path: string;
  active: boolean;
}> {
  const resolved = resolve(instancesRootOrActiveDir);
  const active = hasActiveInstance && resolved.endsWith(".agent") ? resolved : undefined;
  const root = active ? dirname(active) : resolved;
  return discoverInstanceDirectories(root).map((id) => {
    const path = join(root, id);
    const item = { id, path, active: path === active };
    try {
      const { agentStudio } = readConsoleStudioConfig(path);
      return { ...item, name: agentStudio.displayName, role: agentStudio.primaryRole ?? "" };
    } catch {
      return { ...item, name: id.slice(0, -6), role: "" };
    }
  });
}

export async function distillAndOptionallyApplyCard(
  runtime: KernelBrandDaemonRuntime,
  input: {
    asset: unknown;
    format?: string;
    provider?: string;
    apply?: boolean;
  }
) {
  const archive = runtime.archiveSignal;
  await runtime.refreshCapabilities();
  const { card, identity, distilled, voiceExemplars } = await decodeProfileCard(
    runtime.extensionHost, input.asset, input.format, input.provider
  );
  let appliedConfig: InstanceConsoleStudioConfig | undefined;

  if (input.apply) {
    if (archive.aborted || runtime.mutableState.rollbackInProgress) throw new LifecycleRequestError(409, "ASSET_TARGET_CHANGED");
    if (!runtime.hasActiveInstance) throw new LifecycleRequestError(409, "NO_ACTIVE_INSTANCE");
    const customExemplars = readConsoleStudioConfig(runtime.instanceDir).agentStudio.styleExemplars
      .filter(item => !/^ex_distilled_\d+$/u.test(item.id));

    appliedConfig = updateStudioConfig(runtime, {
      onboardingCompleted: true,
      agentStudio: {
        currentCharacterCard: card,
        styleExemplars: [
          ...voiceExemplars.map((example, index) => ({
            id: `ex_distilled_${index + 1}`,
            contextTag: example.scene_tags[0] || "蒸馏样本",
            user: "日常对话样本",
            assistant: [...example.text].slice(0, 180).join("")
          })),
          ...customExemplars
        ]
      }
    });
  }

  return {
    distilled,
    card,
    identity,
    applied: Boolean(input.apply),
    studioConfig: appliedConfig
  };
}

export function reviewGrowthProposal(
  runtime: KernelBrandDaemonRuntime,
  proposalId: string,
  decision: "approved" | "rejected"
) {
  const studio = readConsoleStudioConfig(runtime.instanceDir);
  const proposals = studio.evolution.growthProposals.map((item) =>
    item.id === proposalId ? { ...item, status: decision } : item
  );
  const chosen = studio.evolution.growthProposals.find((item) => item.id === proposalId);

  if (chosen && decision === "approved" && chosen.targetFile === "narrative.md") {
    const narrativePath = join(runtime.instanceDir, "narrative.md");
    const existing = existsSync(narrativePath) ? readFileSync(narrativePath, "utf8") : "";
    const addition = `\n## 演化记录 (${new Date().toISOString().slice(0, 10)})\n- ${chosen.afterText}\n`;
    writeFileSync(narrativePath, `${existing.trimEnd()}${addition}`, "utf8");
  }

  const saved = updateStudioConfig(runtime, { evolution: { growthProposals: proposals } });
  return { ok: true, proposalId, decision, studioConfig: saved };
}

export function runManualConsolidation(runtime: KernelBrandDaemonRuntime) {
  const studio = readConsoleStudioConfig(runtime.instanceDir);
  const nowMs = runtime.virtualClock.nowMs();
  const timeStr = new Date(nowMs).toISOString().slice(11, 16);
  const sources: string[] = [];
  const accepted = runtime.consolidationWorker.runSleepMemoryConsolidation((id) => sources.push(id));
  const entry = {
    id: "cns_" + randomUUID(),
    date: `刚刚 ${timeStr}`,
    title: "后台记忆整理完成 · Level-0 原始事件巩固",
    content: "本次 W3 巩固接受了 " + accepted + " 项记忆提议。",
    kind: "consolidation_summary" as const
  };
  const nextJournal = [entry, ...studio.evolution.consolidationJournal].slice(0, 12);
  runtime.storage.appendEvent({
    event_id: "evt_consolidate_" + randomUUID(),
    wall_ts_ms: Date.now(),
    virtual_ts_ms: nowMs,
    source_channel_id: "kernel.w3.consolidation",
    principal_id: "system:w3",
    principal_trust: "environment_sensor",
    venue_type: "local_ambient",
    audience_scope: "only_owner",
    event_category: "sleep_consolidation_run",
    modality: "text",
    summary_text: entry.content,
    payload_json: JSON.stringify({
      ...entry,
      source_event_ids: sources,
      memory_ids: sources.map((id) => "mem_consolidated_" + id)
    }),
    state_rev_after: runtime.coordinator.getSnapshot().state_rev,
    active_modules_mask: 31
  });
  const saved = updateStudioConfig(runtime, { evolution: { consolidationJournal: nextJournal } });
  return { ok: true, entry, studioConfig: saved };
}

export async function ingestKnowledgeDocument(
  runtime: KernelBrandDaemonRuntime,
  input: { collectionId: string; title: string; content: string },
  sandbox = false
) {
  const storage = sandbox ? runtime.sandboxStorage : runtime.storage;
  prepareKnowledgeLibrary(storage);
  if (!input.content.trim()) return { ok: false, error: "EMPTY_DOCUMENT_CONTENT" };
  storage.sqlite
    .prepare("INSERT OR IGNORE INTO knowledge_collections(id,name) VALUES(?,?)")
    .run(input.collectionId, input.collectionId);
  const result = await importKnowledge(
    runtime,
    storage,
    input.collectionId,
    input.title,
    Buffer.from(input.content),
    "text"
  );
  const config = readInstanceProfileConfig(runtime.instanceDir).capabilities.knowledge;
  return {
    ok: true,
    collectionId: input.collectionId,
    ...result,
    chunkSize: config.chunkSize,
    chunkOverlap: config.chunkOverlap
  };
}

export async function searchKnowledgeChunks(
  runtime: KernelBrandDaemonRuntime,
  input: { query: string; collectionId?: string },
  sandbox = false
) {
  const storage = sandbox ? runtime.sandboxStorage : runtime.storage;
  const result = await searchKnowledge(
    runtime,
    storage,
    input.query,
    allowedCollections(storage, input.collectionId ? [input.collectionId] : undefined, "only_owner", true)
  );
  return {
    ...result,
    ok: true,
    query: input.query,
    results: result.results.map((h) => ({
      ...h,
      chunk_id: h.chunkId,
      collection_id: h.collectionId,
      source_uri: h.title,
      content_text: h.excerpt,
      citation_count: Number(
        storage.sqlite.prepare("SELECT citation_count FROM knowledge_chunks WHERE chunk_id=?").get(h.chunkId)
          ?.citation_count ?? 0
      )
    }))
  };
}

export function createPrivacyScrubbedReleasePackage(
  runtime: KernelBrandDaemonRuntime,
  input: {
    packageType?: "blueprint-template" | "kernelbrandpack";
    includePromptBricks?: boolean;
    includeReferenceBooks?: boolean;
    includeSkillsAndFlows?: boolean;
  }
) {
  const studio = readConsoleStudioConfig(runtime.instanceDir);
  const card = exportInstanceToCharacterCardV3(runtime.instanceDir, { view: "current" });
  const { name: displayName } = card.data;
  const { character_book: _book, ...dataWithoutBook } = card.data;
  const { "kernelbrand.studio.v1": previousStudio, ...authorExtensions } = card.data.extensions;
  const previousFields = previousStudio && typeof previousStudio === "object" && !Array.isArray(previousStudio)
    ? previousStudio as Record<string, unknown> : {};
  // An explicit exclusion also removes that section from an older published card.
  const { prompt_bricks: _prompts, reference_books: _references, skills: _skills, eca_flows: _flows, ...carriedFields } = previousFields;
  const publishedCard = {
    ...card,
    data: {
      ...(input.includeReferenceBooks === false ? dataWithoutBook : card.data),
      extensions: { ...authorExtensions, ...(Object.keys(carriedFields).length && { "kernelbrand.studio.v1": carriedFields }) }
    }
  };
  const asPack = input.packageType === "kernelbrandpack";
  const studioAssets = {
    exported_at: new Date().toISOString(),
    avatar_emoji: studio.agentStudio.avatarEmoji,
    tagline: studio.agentStudio.tagline,
    signature_phrases: studio.agentStudio.signaturePhrases,
    banned_cliches: studio.agentStudio.bannedCliches,
    style_exemplars: studio.agentStudio.styleExemplars,
    continuous_dynamics_policy: studio.agentStudio.continuousDynamicsPolicy,
    schedule_anchors: studio.agentStudio.scheduleAnchors,
    ...(input.includePromptBricks !== false ? { prompt_bricks: studio.agentStudio.promptBricks } : {}),
    ...(input.includeReferenceBooks !== false ? { reference_books: studio.agentStudio.referenceBooks } : {}),
    ...(input.includeSkillsAndFlows !== false
      ? { skills: studio.ecosystem.skills, eca_flows: studio.ecosystem.ecaFlows }
      : {})
  };
  const blueprint = asPack ? undefined : blueprintFromCharacterCardV3(publishedCard);
  const payload = blueprint
    ? { ...blueprint, extensions: { ...blueprint.extensions, "kernelbrand.studio.v1": { ...carriedFields, ...studioAssets } } }
    : {
        schema: "kernelbrand.creator_pack.v1",
        ...studioAssets,
        character_card: publishedCard,
        display_name: displayName,
        core_system_prompt: projectCharacterIdentity(publishedCard).coreSystemPrompt
      };
  // Retain the exclusion receipt without loading excluded archive data into the release payload.
  const bundled = bundlePrivacyScrubbedCreatorAsset({
    ...payload,
    event_log: undefined,
    private_memories: undefined,
    api_key: undefined,
    owner_master_token: undefined,
    vault_secrets: undefined,
    agent_core_sqlite: undefined
  });
  const slug = displayName.toLowerCase().replace(/[^a-z0-9_-]/gi, "") || "agent";
  return {
    ok: true,
    filename:
      asPack ? `${slug}.kernelbrandpack.json` : `${slug}.agent-blueprint.json`,
    sha256: bundled.sha256,
    excluded_keys: bundled.excluded_keys,
    scrubbed_events_count: runtime.storage.listEvents({ limit: 500 }).length,
    scrubbed_memories_count: runtime.storage.queryMemoriesWithAudienceGuard({
      audience_scope: "only_owner",
      principal_trust: "owner_verified",
      current_virtual_ts: runtime.virtualClock.nowMs(),
      limit: 500
    }).length,
    scrubbed_payload: bundled.payload
  };
}

export function createNewAgentInstance(
  runtime: KernelBrandDaemonRuntime,
  input: {
    slug?: string;
    displayName?: string;
    coreSystemPrompt?: string;
    cardId?: string;
    card?: CharacterCardInput;
    avatarEmoji?: string;
  }
) {
  if (runtime.mutableState.rollbackInProgress) throw new LifecycleRequestError(409, "SNAPSHOT_ROLLBACK_IN_PROGRESS");
  if (input.cardId && input.card !== undefined) throw new LifecycleRequestError(400, "MULTIPLE_CHARACTER_SOURCES");
  if (!input.cardId && input.card === undefined && !input.displayName?.trim()) {
    throw new LifecycleRequestError(400, "CHARACTER_NAME_REQUIRED");
  }
  const card = input.cardId
    ? getHostCharacterCard(runtime.hostDir, input.cardId)
    : input.card ?? {
        name: input.displayName?.trim(),
        system_prompt: input.coreSystemPrompt?.trim() ?? ""
      };
  if (card === undefined) throw new LifecycleRequestError(404, "CARD_NOT_FOUND");
  const slug = input.slug?.toLowerCase()
    .replace(/[^a-z0-9_-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "") || undefined;
  const layout = instantiateAgentFromBlueprint({
    instancesDirPath: runtime.instancesRoot,
    hostDirPath: runtime.hostDir,
    card,
    cardId: input.cardId,
    slug,
    avatarEmoji: input.avatarEmoji,
    ...(input.cardId || input.card ? { onboardingCompleted: true } : {})
  });

  return {
    ok: true,
    id: basename(layout.rootPath),
    path: layout.rootPath,
    instances: runtime.listAgentInstances()
  };
}
