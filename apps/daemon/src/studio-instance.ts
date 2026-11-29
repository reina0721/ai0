import { allowedCollections, importKnowledge, searchKnowledge } from "./knowledge-service.js";
import { prepareKnowledgeLibrary } from "@ai0/storage";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  initializeInstanceDirectory,
  readConsoleStudioConfig,
  readInstanceArchiveConfig,
  readInstanceProfileConfig,
  resolveRolePreset,
  writeConsoleStudioConfig,
  type InstanceConsoleStudioConfig,
  type RolePresetId
} from "@ai0/storage";
import { bundlePrivacyScrubbedCreatorAsset, decodeProfileCard } from "./asset-bundler.js";
import type { Ai0DaemonRuntime } from "./index.js";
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
      return { ...item, name: agentStudio.displayName, role: resolveRolePreset(agentStudio.primaryRole).label };
    } catch {
      return { ...item, name: id.slice(0, -6), role: "通用智能体" };
    }
  });
}

export async function distillAndOptionallyApplyCard(
  runtime: Ai0DaemonRuntime,
  input: {
    card: Record<string, unknown>;
    asset?: unknown;
    format?: string;
    provider?: string;
    apply?: boolean;
    roleArchetype?: RolePresetId;
  }
) {
  const archive = runtime.archiveSignal;
  await runtime.refreshCapabilities();
  const distilled = await decodeProfileCard(runtime.extensionHost, input.asset ?? input.card, input.format, input.provider);
  if (input.apply && archive.aborted) throw new Error("ASSET_TARGET_CHANGED");
  const cardName = distilled.identity_dna.name || String(distilled.clean.display_name ?? "Agent");
  const cardDesc = distilled.identity_dna.description || distilled.identity_dna.personality;
  let appliedConfig: InstanceConsoleStudioConfig | undefined;

  if (input.apply) {
    const current = readConsoleStudioConfig(runtime.instanceDir);
    const nextRole = input.roleArchetype ?? current.agentStudio.primaryRole;
    const rolePreset = resolveRolePreset(nextRole);
    const nextExemplars = distilled.voice_exemplars.length
      ? distilled.voice_exemplars.map((ex, idx) => ({
          id: `ex_distilled_${idx + 1}`,
          contextTag: ex.scene_tags[0] || "蒸馏样本",
          user: "日常对话样本",
          assistant: ex.text.slice(0, 180)
        }))
      : current.agentStudio.styleExemplars;

    const nextReferenceBooks = distilled.lore_entries.length
      ? [
          ...distilled.lore_entries.map((entry, idx) => ({
            id: `ref_distilled_${idx + 1}`,
            title: String(entry.comment ?? entry.name ?? entry.id ?? `蒸馏词条 #${idx + 1}`),
            keys: Array.isArray(entry.keys) ? entry.keys.map((k) => String(k)) : [cardName],
            secondaryKeys: [],
            priority: 85,
            tokenBudget: 160,
            content: String(entry.content ?? ""),
            enabled: true
          })),
          ...current.agentStudio.referenceBooks
        ].slice(0, 12)
      : current.agentStudio.referenceBooks;

    appliedConfig = updateStudioConfig(runtime, {
      onboardingCompleted: true,
      agentStudio: {
        displayName: cardName,
        primaryRole: nextRole,
        coreSystemPrompt: cardDesc.trim() || current.agentStudio.coreSystemPrompt,
        signaturePhrases: rolePreset.signaturePhrases,
        styleExemplars: nextExemplars,
        referenceBooks: nextReferenceBooks
      }
    });
  }

  return {
    distilled,
    applied: Boolean(input.apply),
    studioConfig: appliedConfig
  };
}

export function reviewGrowthProposal(
  runtime: Ai0DaemonRuntime,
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

export function runManualConsolidation(runtime: Ai0DaemonRuntime) {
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
  runtime: Ai0DaemonRuntime,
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
  runtime: Ai0DaemonRuntime,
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
  runtime: Ai0DaemonRuntime,
  input: {
    packageType?: "blueprint-template" | "ai0pack";
    includePromptBricks?: boolean;
    includeReferenceBooks?: boolean;
    includeSkillsAndFlows?: boolean;
  }
) {
  const studio = readConsoleStudioConfig(runtime.instanceDir);
  const archive = readInstanceArchiveConfig(runtime.instanceDir);
  const rawAsset = {
    schema: input.packageType === "ai0pack" ? "ai0.creator_pack.v1" : "ai0.agent_blueprint.v1",
    exported_at: new Date().toISOString(),
    display_name: studio.agentStudio.displayName,
    avatar_emoji: studio.agentStudio.avatarEmoji,
    tagline: studio.agentStudio.tagline,
    primary_role: studio.agentStudio.primaryRole,
    work_venue_role: studio.agentStudio.workVenueRole,
    ontological_mode: studio.agentStudio.ontologicalMode,
    core_system_prompt: studio.agentStudio.coreSystemPrompt,
    signature_phrases: studio.agentStudio.signaturePhrases,
    banned_cliches: studio.agentStudio.bannedCliches,
    style_exemplars: studio.agentStudio.styleExemplars,
    continuous_dynamics_policy: studio.agentStudio.continuousDynamicsPolicy,
    schedule_anchors: studio.agentStudio.scheduleAnchors,
    ...(input.includePromptBricks !== false ? { prompt_bricks: studio.agentStudio.promptBricks } : {}),
    ...(input.includeReferenceBooks !== false ? { reference_books: studio.agentStudio.referenceBooks } : {}),
    ...(input.includeSkillsAndFlows !== false
      ? { skills: studio.ecosystem.skills, eca_flows: studio.ecosystem.ecaFlows }
      : {}),
    // Deliberately supply sensitive keys so the privacy scrubber proves physical stripping:
    event_log: runtime.storage.listEvents({ limit: 5 }),
    private_memories: ["[OWNER_SECRET_MUST_BE_SCRUBBED]"],
    api_key: "sk-must-be-stripped",
    owner_master_token: "token-must-be-stripped",
    vault_secrets: { deepseek: "secret" },
    agent_core_sqlite: archive.manifest.instance_id
  };

  const bundled = bundlePrivacyScrubbedCreatorAsset(rawAsset);
  const slug = studio.agentStudio.displayName.toLowerCase().replace(/[^a-z0-9_-]/gi, "") || "agent";
  return {
    ok: true,
    filename:
      input.packageType === "ai0pack" ? `${slug}.ai0pack.json` : `${slug}.agent-blueprint.json`,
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
  runtime: Ai0DaemonRuntime,
  input: { slug: string; displayName: string; primaryRole: RolePresetId; avatarEmoji?: string }
) {
  const safeSlug =
    (input.slug || input.displayName || `agent_${Date.now()}`)
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "") || `agent-${Date.now()}`;
  const targetDir = resolve(runtime.instancesRoot, `${safeSlug}.agent`);
  try {
    mkdirSync(targetDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("INSTANCE_ALREADY_EXISTS");
    throw error;
  }
  initializeInstanceDirectory(targetDir);
  const preset = resolveRolePreset(input.primaryRole);
  const studio = readConsoleStudioConfig(targetDir, input.displayName || safeSlug);
  studio.agentStudio.displayName = input.displayName || safeSlug;
  studio.agentStudio.avatarEmoji = input.avatarEmoji || preset.icon;
  studio.agentStudio.primaryRole = input.primaryRole;
  studio.agentStudio.coreSystemPrompt = preset.defaultPromptHint;
  studio.agentStudio.signaturePhrases = preset.signaturePhrases;
  studio.agentStudio.maxBlackboardTokens = preset.tokenBudget;
  writeConsoleStudioConfig(targetDir, studio);

  return {
    ok: true,
    id: `${safeSlug}.agent`,
    path: targetDir,
    instances: runtime.listAgentInstances()
  };
}
