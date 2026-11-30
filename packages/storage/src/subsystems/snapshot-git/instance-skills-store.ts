import { atomicWriteText } from "./atomic-file.js";
import { createHash } from "node:crypto";
import {
  existsSync, lstatSync, readdirSync,
  readFileSync, rmSync
} from "node:fs";
import { join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";

import {
  AgentSkillRecordSchema,
  assertSafeSkillFrontmatter,
  CarrierProjectionSchema,
  SkillMarkdownFrontmatterSchema,
  type AgentSkillRecord,
  type AudienceScope,
  type CapabilityRisk,
  type CarrierProjection
} from "@kernelbrand/protocol";

export interface SkillsStateFile {
  schemaVersion: 1;
  enabledOverrides: Record<string, boolean>;
}

export function getInstanceSkillsDir(instanceDirPath: string): string {
  return join(resolve(instanceDirPath), "skills");
}

export function getInstanceSkillsStatePath(instanceDirPath: string): string {
  return join(resolve(instanceDirPath), "config", "skills_state.json");
}

export function sanitizeSkillSlug(input: string): string {
  const slug = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 64);
  if (!slug || slug === "." || slug === "..") {
    throw new Error("无效的技能目录标识（仅允许字母、数字、短横线或下划线）");
  }
  return slug;
}

function readSkillsState(instanceDirPath: string): SkillsStateFile {
  const statePath = getInstanceSkillsStatePath(instanceDirPath);
  if (!existsSync(statePath)) {
    return { schemaVersion: 1, enabledOverrides: {} };
  }
  try {
    const parsed = JSON.parse(readFileSync(statePath, "utf8")) as Partial<SkillsStateFile>;
    return {
      schemaVersion: 1,
      enabledOverrides:
        parsed.enabledOverrides && typeof parsed.enabledOverrides === "object"
          ? parsed.enabledOverrides
          : {}
    };
  } catch {
    return { schemaVersion: 1, enabledOverrides: {} };
  }
}

function writeSkillsState(instanceDirPath: string, state: SkillsStateFile): void {
  atomicWriteText(getInstanceSkillsStatePath(instanceDirPath), `${JSON.stringify(state, null, 2)}\n`);
}

export interface ParsedSkillMarkdown {
  readonly frontmatter: Record<string, unknown>;
  readonly bodyMarkdown: string;
}

export function parseSkillMarkdown(rawText: string): ParsedSkillMarkdown {
  const normalized = rawText.replace(/^\uFEFF/u, "").replace(/\r\n?/gu, "\n");
  const match = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)([\s\S]*)$/u.exec(normalized);
  if (!match) {
    return { frontmatter: {}, bodyMarkdown: normalized.trim() };
  }

  const frontmatter: unknown = parseYaml(match[1]!, { maxAliasCount: 0, merge: false, uniqueKeys: true });
  assertSafeSkillFrontmatter(frontmatter);
  return { frontmatter, bodyMarkdown: match[2]!.trim() };
}

export function serializeSkillMarkdown(record: {
  projections?: readonly CarrierProjection[];
  id: string;
  displayName: string;
  description: string;
  requiredMcpTools: readonly string[];
  capabilityRisk: CapabilityRisk;
  maxAudienceScope: AudienceScope;
  inCharacterDemeanor: string;
  crystallizeAsEpisodicMemory: boolean;
  requiredVaultSecrets: readonly string[];
  invocationPolicy?: AgentSkillRecord["invocationPolicy"];
  allowedTools?: readonly string[];
  whenToUse?: string;
  bodyMarkdown: string;
}): string {
  const lines = [
    "---",
    ...(record.projections ? [`projections: ${JSON.stringify(record.projections)}`] : []),
    `skill_id: ${JSON.stringify(record.id)}`,
    `display_name: ${JSON.stringify(record.displayName)}`,
    `description: ${JSON.stringify(record.description)}`,
    `required_mcp_tools: ${JSON.stringify([...record.requiredMcpTools])}`,
    `capability_risk: ${JSON.stringify(record.capabilityRisk)}`,
    `max_audience_scope: ${JSON.stringify(record.maxAudienceScope)}`,
    `in_character_demeanor: ${JSON.stringify(record.inCharacterDemeanor)}`,
    `crystallize_as_episodic_memory: ${record.crystallizeAsEpisodicMemory ? "true" : "false"}`,
    `required_vault_secrets: ${JSON.stringify([...record.requiredVaultSecrets])}`,
    ...(record.allowedTools ? [`allowed-tools: ${JSON.stringify(record.allowedTools)}`] : []),
    ...(record.invocationPolicy ? [
      `disable-model-invocation: ${!record.invocationPolicy.modelInvocable}`,
      `user-invocable: ${record.invocationPolicy.userInvocable}`
    ] : []),
    ...(record.whenToUse !== undefined ? [`when-to-use: ${JSON.stringify(record.whenToUse)}`] : []),
    "---",
    "",
    record.bodyMarkdown.trim(),
    ""
  ];
  return lines.join("\n");
}

function scanSkillsDirectory(
  rootDir: string,
  source: "instance_user" | "plugin_bundled",
  enabledOverrides: Record<string, boolean>
): AgentSkillRecord[] {
  if (!existsSync(rootDir)) return [];
  const results: AgentSkillRecord[] = [];
  const entries = readdirSync(rootDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  );
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const skillPath = join(rootDir, entry.name, "SKILL.md");
    if (!existsSync(skillPath)) continue;
    try {
      const stats = lstatSync(skillPath);
      if (!stats.isFile() || stats.size > 128 * 1024) continue;
      const bytes = readFileSync(skillPath);
      const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      const { frontmatter, bodyMarkdown } = parseSkillMarkdown(content);
      const open = SkillMarkdownFrontmatterSchema.safeParse(frontmatter);
      if (frontmatter.name !== undefined && (!open.success || open.data.name !== entry.name)) continue;
      const id =
        typeof frontmatter.skill_id === "string" && frontmatter.skill_id.trim()
          ? frontmatter.skill_id.trim()
          : `${source === "plugin_bundled" ? "plugin" : "instance"}.skill.${entry.name}`;
      const displayName =
        typeof frontmatter.display_name === "string" && frontmatter.display_name.trim()
          ? frontmatter.display_name.trim()
          : typeof frontmatter.name === "string" && frontmatter.name.trim()
            ? frontmatter.name.trim()
            : entry.name;
      const riskRaw = typeof frontmatter.capability_risk === "string" ? frontmatter.capability_risk : "read_only_safe";
      const capabilityRisk: CapabilityRisk =
        riskRaw === "low_read_and_scoped_write" || riskRaw === "high_side_effect_privileged"
          ? riskRaw
          : "read_only_safe";
      const scopeRaw = typeof frontmatter.max_audience_scope === "string" ? frontmatter.max_audience_scope : "only_owner";
      const maxAudienceScope: AudienceScope =
        scopeRaw === "public_all" || scopeRaw.startsWith("group:")
          ? (scopeRaw as AudienceScope)
          : "only_owner";

      const record = AgentSkillRecordSchema.parse({
        projections: frontmatter.projections,
        id,
        slug: entry.name,
        displayName,
        description: typeof frontmatter.description === "string" ? frontmatter.description : "",
        source,
        filePath: skillPath,
        readonly: source === "plugin_bundled",
        enabled: enabledOverrides[id] ?? true,
        requiredMcpTools: Array.isArray(frontmatter.required_mcp_tools)
          ? frontmatter.required_mcp_tools.map(String)
          : [],
        requiredVaultSecrets: Array.isArray(frontmatter.required_vault_secrets)
          ? frontmatter.required_vault_secrets.map(String)
          : [],
        capabilityRisk,
        maxAudienceScope,
        inCharacterDemeanor:
          typeof frontmatter.in_character_demeanor === "string"
            ? frontmatter.in_character_demeanor
            : "",
        crystallizeAsEpisodicMemory: Boolean(frontmatter.crystallize_as_episodic_memory),
        originTrust: "trusted_host",
        invocationPolicy: open.success ? open.data.invocation_policy : undefined,
        allowedTools: open.success ? open.data.allowed_tools : undefined,
        whenToUse: open.success ? open.data.when_to_use : undefined,
        documentDigest: createHash("sha256").update(bytes).digest("hex"),
        bodyMarkdown,
        updatedAt: stats.mtime.toISOString()
      });
      results.push(record);
    } catch {
      // Skip malformed SKILL.md files rather than breaking console discovery
    }
  }
  return results;
}

export function listAgentSkills(
  instanceDirPath: string,
  bundledSkillsDir?: string
): AgentSkillRecord[] {
  const state = readSkillsState(instanceDirPath);
  const userSkills = scanSkillsDirectory(getInstanceSkillsDir(instanceDirPath), "instance_user", state.enabledOverrides);
  const bundledSkills = bundledSkillsDir
    ? scanSkillsDirectory(bundledSkillsDir, "plugin_bundled", state.enabledOverrides)
    : [];
  const seen = new Set(userSkills.map((s) => s.id));
  return [...userSkills, ...bundledSkills.filter((s) => !seen.has(s.id))];
}

export function setAgentSkillEnabled(
  instanceDirPath: string,
  skillId: string,
  enabled: boolean
): void {
  const state = readSkillsState(instanceDirPath);
  state.enabledOverrides[skillId] = enabled;
  writeSkillsState(instanceDirPath, state);
}

export interface SaveUserSkillInput {
  projections?: CarrierProjection[];
  slug?: string;
  id?: string;
  displayName: string;
  description?: string;
  requiredMcpTools?: readonly string[];
  requiredVaultSecrets?: readonly string[];
  invocationPolicy?: AgentSkillRecord["invocationPolicy"];
  allowedTools?: readonly string[];
  whenToUse?: string;
  capabilityRisk?: CapabilityRisk;
  maxAudienceScope?: AudienceScope;
  inCharacterDemeanor?: string;
  crystallizeAsEpisodicMemory?: boolean;
  bodyMarkdown: string;
  enabled?: boolean;
}

export function saveUserAgentSkill(
  instanceDirPath: string,
  input: SaveUserSkillInput
): AgentSkillRecord {
  const slug = sanitizeSkillSlug(input.slug || input.displayName || "custom-skill");
  const id = input.id?.trim() || `instance.skill.${slug}`;
  const skillDir = join(getInstanceSkillsDir(instanceDirPath), slug);
  const filePath = join(skillDir, "SKILL.md");

  const markdown = serializeSkillMarkdown({
    projections: input.projections,
    id,
    displayName: input.displayName.trim() || slug,
    description: input.description?.trim() ?? "",
    requiredMcpTools: input.requiredMcpTools ?? [],
    requiredVaultSecrets: input.requiredVaultSecrets ?? [],
    invocationPolicy: input.invocationPolicy,
    allowedTools: input.allowedTools,
    whenToUse: input.whenToUse,
    capabilityRisk: input.capabilityRisk ?? "read_only_safe",
    maxAudienceScope: input.maxAudienceScope ?? "only_owner",
    inCharacterDemeanor: input.inCharacterDemeanor?.trim() ?? "",
    crystallizeAsEpisodicMemory: Boolean(input.crystallizeAsEpisodicMemory),
    bodyMarkdown: input.bodyMarkdown
  });

  atomicWriteText(filePath, markdown);
  if (input.enabled !== undefined) {
    setAgentSkillEnabled(instanceDirPath, id, input.enabled);
  }
  const skills = listAgentSkills(instanceDirPath);
  return (
    skills.find((s) => s.slug === slug) ??
    AgentSkillRecordSchema.parse({
      id,
      slug,
      displayName: input.displayName.trim() || slug,
      description: input.description?.trim() ?? "",
      source: "instance_user",
      filePath,
      readonly: false,
      enabled: input.enabled ?? true,
      requiredMcpTools: [...(input.requiredMcpTools ?? [])],
      requiredVaultSecrets: [...(input.requiredVaultSecrets ?? [])],
      capabilityRisk: input.capabilityRisk ?? "read_only_safe",
      maxAudienceScope: input.maxAudienceScope ?? "only_owner",
      inCharacterDemeanor: input.inCharacterDemeanor?.trim() ?? "",
      crystallizeAsEpisodicMemory: Boolean(input.crystallizeAsEpisodicMemory),
      bodyMarkdown: input.bodyMarkdown
    })
  );
}

export function importUserSkillMarkdown(
  instanceDirPath: string,
  rawMarkdown: string,
  preferredSlug?: string
): AgentSkillRecord {
  const { frontmatter, bodyMarkdown } = parseSkillMarkdown(rawMarkdown);
  const open = SkillMarkdownFrontmatterSchema.safeParse(frontmatter);
  if (frontmatter.name !== undefined && !open.success) throw open.error;
  const displayName =
    typeof frontmatter.display_name === "string" && frontmatter.display_name.trim()
      ? frontmatter.display_name.trim()
      : typeof frontmatter.name === "string" && frontmatter.name.trim()
        ? frontmatter.name.trim()
        : preferredSlug || "imported-skill";
  const slug = sanitizeSkillSlug(
    preferredSlug ||
      (typeof frontmatter.skill_id === "string" ? frontmatter.skill_id.split(".").pop() ?? displayName : displayName)
  );
  const riskRaw = typeof frontmatter.capability_risk === "string" ? frontmatter.capability_risk : "read_only_safe";
  const capabilityRisk: CapabilityRisk =
    riskRaw === "low_read_and_scoped_write" || riskRaw === "high_side_effect_privileged"
      ? riskRaw
      : "read_only_safe";
  const scopeRaw = typeof frontmatter.max_audience_scope === "string" ? frontmatter.max_audience_scope : "only_owner";
  const maxAudienceScope: AudienceScope =
    scopeRaw === "public_all" || scopeRaw.startsWith("group:")
      ? (scopeRaw as AudienceScope)
      : "only_owner";

  return saveUserAgentSkill(instanceDirPath, {
    projections: CarrierProjectionSchema.array().optional().parse(frontmatter.projections),
    slug,
    id:
      typeof frontmatter.skill_id === "string" && frontmatter.skill_id.trim()
        ? frontmatter.skill_id.trim()
        : `instance.skill.${slug}`,
    displayName,
    description: typeof frontmatter.description === "string" ? frontmatter.description : "",
    invocationPolicy: open.success ? open.data.invocation_policy : undefined,
    allowedTools: open.success ? open.data.allowed_tools : undefined,
    whenToUse: open.success ? open.data.when_to_use : undefined,
    requiredMcpTools: Array.isArray(frontmatter.required_mcp_tools)
      ? frontmatter.required_mcp_tools.map(String)
      : [],
    requiredVaultSecrets: Array.isArray(frontmatter.required_vault_secrets)
      ? frontmatter.required_vault_secrets.map(String)
      : [],
    capabilityRisk,
    maxAudienceScope,
    inCharacterDemeanor:
      typeof frontmatter.in_character_demeanor === "string"
        ? frontmatter.in_character_demeanor
        : "",
    crystallizeAsEpisodicMemory: Boolean(frontmatter.crystallize_as_episodicMemory ?? frontmatter.crystallize_as_episodic_memory),
    bodyMarkdown: bodyMarkdown || rawMarkdown.trim(),
    enabled: true
  });
}

export function deleteUserAgentSkill(
  instanceDirPath: string,
  skillIdOrSlug: string,
  bundledSkillsDir?: string
): void {
  const all = listAgentSkills(instanceDirPath, bundledSkillsDir);
  const target = all.find((s) => s.id === skillIdOrSlug || s.slug === skillIdOrSlug);
  if (!target) {
    throw new Error(`未找到技能：${skillIdOrSlug}`);
  }
  if (target.readonly || target.source === "plugin_bundled") {
    throw new Error("插件内置技能为只读，无法删除（可停用或复制为自定义技能）");
  }
  const safeSlug = sanitizeSkillSlug(target.slug);
  rmSync(join(getInstanceSkillsDir(instanceDirPath), safeSlug), { recursive: true, force: true });
  const state = readSkillsState(instanceDirPath);
  delete state.enabledOverrides[target.id];
  writeSkillsState(instanceDirPath, state);
}
