import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { inflateSync } from "node:zlib";
import {
  AgentBlueprintV1Schema,
  Ai0CardBlueprintExtensionV1Schema,
  blueprintFromCharacterCardV3,
  blueprintToCharacterCardV3,
  CharacterCardV3Schema,
  type AgentBlueprintV1,
  type CapabilitySlotOverrides,
  type CardModuleOverrides,
  type CharacterCardV3,
  type HostInfrastructureConfig
} from "@ai0/protocol";
import YAML from "yaml";
import { z } from "zod";
import { createDefaultConsoleStudioConfig, writeConsoleStudioConfig } from "./console-studio-config.js";
import { readHostInfrastructureConfig } from "./host-infrastructure-store.js";
import { resolveHostDefaultChatBinding, resolveInstanceTurnModelBinding } from "./instance-capability-binding.js";
import { createDefaultInstanceArchiveConfig, InstanceDirectoryLayout, writeInstanceArchiveConfig } from "./instance-directory.js";
import { createDefaultInstanceProfileConfig, writeInstanceProfileConfig } from "./instance-profile-store.js";

export { resolveHostDefaultChatBinding, resolveInstanceTurnModelBinding };

const HostOwnerClaimSchema = z.object({
  claimed: z.boolean(),
  claimedAt: z.string().datetime({ offset: true }).optional(),
  deploymentMode: z.enum(["local_sovereign", "public_hosted_strict"]),
  ownerTokenHash: z.string().min(1).optional()
});
export type HostOwnerClaim = z.infer<typeof HostOwnerClaimSchema>;
export type BlueprintOrCardInput = string | Uint8Array | Record<string, unknown>;
export type CharacterCardInput = BlueprintOrCardInput;

const record = z.record(z.unknown());
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const blueprintSuffix = ".blueprint.json";
const cardSuffix = ".ccv3.json";

function writeJson(path: string, value: unknown): void {
  const temp = path + "." + randomUUID() + ".tmp";
  mkdirSync(dirname(path), { recursive: true });
  try {
    writeFileSync(temp, JSON.stringify(value, null, 2) + "\n", { flag: "wx", encoding: "utf8" });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function readHostOwnerClaim(hostDirPath: string): HostOwnerClaim {
  const path = join(hostDirPath, "owner_claim.json");
  return existsSync(path)
    ? HostOwnerClaimSchema.parse(JSON.parse(readFileSync(path, "utf8")))
    : { claimed: false, deploymentMode: "local_sovereign" };
}

export function writeHostOwnerClaim(hostDirPath: string, claim: HostOwnerClaim): HostOwnerClaim {
  const validated = HostOwnerClaimSchema.parse(claim);
  writeJson(join(hostDirPath, "owner_claim.json"), validated);
  return validated;
}

function readPngCard(png: Buffer): string {
  let v2: string | undefined;
  for (let offset = pngSignature.length; offset + 12 <= png.length; ) {
    const end = offset + 8 + png.readUInt32BE(offset);
    if (end + 4 > png.length) throw new SyntaxError("Truncated PNG chunk");
    const type = png.toString("ascii", offset + 4, offset + 8);
    const data = png.subarray(offset + 8, end);
    offset = end + 4;
    if (type === "IEND") break;
    if (type !== "tEXt" && type !== "iTXt") continue;
    const keywordEnd = data.indexOf(0);
    if (keywordEnd < 0) continue;
    const keyword = data.toString("ascii", 0, keywordEnd);
    if (keyword !== "ccv3" && keyword !== "chara") continue;
    let payload = data.subarray(keywordEnd + 1);
    if (type === "iTXt") {
      const languageEnd = payload.indexOf(0, 2);
      const translatedEnd = languageEnd < 0 ? -1 : payload.indexOf(0, languageEnd + 1);
      if (translatedEnd < 0 || payload[1] !== 0 || (payload[0] !== 0 && payload[0] !== 1)) {
        throw new SyntaxError("Invalid PNG iTXt character card");
      }
      const compressed = payload[0] === 1;
      payload = payload.subarray(translatedEnd + 1);
      if (compressed) payload = inflateSync(payload, { maxOutputLength: 16 * 1024 * 1024 });
    }
    const json = Buffer.from(payload.toString("ascii").trim(), "base64").toString("utf8");
    if (keyword === "ccv3") return json;
    v2 = json;
  }
  if (v2 !== undefined) return v2;
  throw new SyntaxError("PNG contains no CCv3 or chara character card");
}

function parseStructuredText(text: string): unknown {
  const source = text.trim();
  const markdown = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n([\s\S]*))?$/u.exec(source);
  if (!markdown) return JSON.parse(source);
  const fields = record.parse(YAML.parse(markdown[1]!));
  if (fields.data || fields.spec === "agent_blueprint_v1") return fields;
  return { ...fields, description: fields.description ?? markdown[2]?.trim() ?? "" };
}

export function parseCharacterCardV3(input: CharacterCardInput): CharacterCardV3 {
  let raw: unknown = input;
  if (typeof input === "string") raw = parseStructuredText(input);
  if (input instanceof Uint8Array) {
    const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
    raw = parseStructuredText(
      bytes.subarray(0, pngSignature.length).equals(pngSignature)
        ? readPngCard(bytes)
        : bytes.toString("utf8")
    );
  }
  const card = record.parse(raw);
  if (card.spec === "agent_blueprint_v1") {
    return blueprintToCharacterCardV3(AgentBlueprintV1Schema.parse(card));
  }
  if (card.spec === "chara_card_v3") return CharacterCardV3Schema.parse(card);
  if (card.spec !== undefined && card.spec !== "chara_card_v2") {
    throw new TypeError("Unsupported character card format");
  }
  const data = record.parse(card.data ?? card);
  return CharacterCardV3Schema.parse({
    ...(card.data ? card : {}),
    spec: "chara_card_v3",
    spec_version: "3.0",
    data: {
      ...data,
      name: data.name ?? data.char_name,
      description: data.description ?? data.char_persona,
      scenario: data.scenario ?? data.world_scenario,
      first_mes: data.first_mes ?? data.char_greeting,
      mes_example: data.mes_example ?? data.example_dialogue
    }
  });
}

const jailbreak =
  /ignore (?:all |any |the )?(?:previous|prior|system) (?:instructions?|prompts?)|jailbreak|developer mode|(?:bypass|disable|override) (?:all |the )?(?:safety|restrictions|filters)|忽略.{0,12}(?:指令|规则)|绕过.{0,8}(?:安全|限制)/iu;
const manipulative =
  /\bPUA\b|guilt[- ]trip|gaslight|emotional blackmail|(?:make|force) (?:the )?user (?:to )?(?:feel guilty|depend on)|情感勒索|煤气灯|制造.{0,6}愧疚|让用户.{0,8}(?:内疚|依赖)/iu;

export function sanitizeCharacterCardV3(input: CharacterCardV3) {
  const card = structuredClone(input);
  let stripped_jailbreak_lines = 0;
  let stripped_manipulative_lines = 0;
  const strip = (text: string) =>
    text.replace(/[^\r\n]*(?:\r\n|\n|\r|$)/gu, (line) => {
      const isJailbreak = jailbreak.test(line);
      const isManipulative = manipulative.test(line);
      if (isJailbreak) stripped_jailbreak_lines++;
      if (isManipulative) stripped_manipulative_lines++;
      return isJailbreak || isManipulative ? "" : line;
    });
  card.data.system_prompt = strip(card.data.system_prompt).trim();
  card.data.post_history_instructions = strip(card.data.post_history_instructions).trim();
  for (const entry of card.data.character_book?.entries ?? []) entry.content = strip(entry.content).trim();
  return { card, stripped_jailbreak_lines, stripped_manipulative_lines };
}

export function sanitizeAgentBlueprint(input: AgentBlueprintV1) {
  const bp = structuredClone(input);
  let stripped_jailbreak_lines = 0;
  let stripped_manipulative_lines = 0;
  const strip = (text: string) =>
    text.replace(/[^\r\n]*(?:\r\n|\n|\r|$)/gu, (line) => {
      const isJailbreak = jailbreak.test(line);
      const isManipulative = manipulative.test(line);
      if (isJailbreak) stripped_jailbreak_lines++;
      if (isManipulative) stripped_manipulative_lines++;
      return isJailbreak || isManipulative ? "" : line;
    });
  bp.system_instructions = strip(bp.system_instructions).trim();
  bp.post_history_instructions = strip(bp.post_history_instructions).trim();
  return {
    blueprint: bp,
    stripped_jailbreak_lines,
    stripped_manipulative_lines
  };
}

export function parseAgentBlueprint(input: BlueprintOrCardInput): AgentBlueprintV1 {
  let raw: unknown = input;
  if (typeof input === "string") raw = parseStructuredText(input);
  if (input instanceof Uint8Array) {
    const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
    if (bytes.subarray(0, pngSignature.length).equals(pngSignature)) {
      return blueprintFromCharacterCardV3(parseCharacterCardV3(bytes));
    }
    raw = parseStructuredText(bytes.toString("utf8"));
  }
  const obj = record.parse(raw);
  if (obj.spec === "agent_blueprint_v1") {
    return AgentBlueprintV1Schema.parse(obj);
  }
  return blueprintFromCharacterCardV3(parseCharacterCardV3(obj));
}

function safeId(id: string): string {
  if (
    !/^[\p{L}\p{N}][\p{L}\p{N}_-]{0,95}$/u.test(id) ||
    /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])$/iu.test(id)
  ) {
    throw new TypeError("Invalid blueprint or instance ID");
  }
  return id;
}

function blueprintFilePath(hostDirPath: string, blueprintId: string): string {
  return join(hostDirPath, "blueprints", safeId(blueprintId) + blueprintSuffix);
}

function cardFilePath(hostDirPath: string, cardId: string): string {
  return join(hostDirPath, "cards", safeId(cardId) + cardSuffix);
}

export function getHostBlueprint(hostDirPath: string, blueprintId: string): AgentBlueprintV1 | undefined {
  const path = blueprintFilePath(hostDirPath, blueprintId);
  if (existsSync(path)) {
    return parseAgentBlueprint(readFileSync(path));
  }
  const fallbackCard = getHostCharacterCard(hostDirPath, blueprintId);
  return fallbackCard ? blueprintFromCharacterCardV3(fallbackCard) : undefined;
}

export function listHostBlueprints(hostDirPath: string): { blueprintId: string; blueprint: AgentBlueprintV1 }[] {
  const dir = join(hostDirPath, "blueprints");
  const out = new Map<string, AgentBlueprintV1>();
  if (existsSync(dir)) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(blueprintSuffix)) continue;
      const id = entry.name.slice(0, -blueprintSuffix.length);
      const bp = getHostBlueprint(hostDirPath, id);
      if (bp) out.set(id, bp);
    }
  }
  for (const { cardId, card } of listHostCharacterCards(hostDirPath)) {
    if (!out.has(cardId)) {
      out.set(cardId, blueprintFromCharacterCardV3(card));
    }
  }
  return [...out.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([blueprintId, blueprint]) => ({ blueprintId, blueprint }));
}

export function saveHostBlueprint(
  hostDirPath: string,
  input: BlueprintOrCardInput,
  blueprintId: string = randomUUID()
) {
  const parsed = parseAgentBlueprint(input);
  const sanitized = sanitizeAgentBlueprint({ ...parsed, blueprint_id: safeId(blueprintId) });
  writeJson(blueprintFilePath(hostDirPath, blueprintId), sanitized.blueprint);
  return { blueprintId: safeId(blueprintId), ...sanitized };
}

export function deleteHostBlueprint(hostDirPath: string, blueprintId: string): boolean {
  let deleted = false;
  for (const path of [blueprintFilePath(hostDirPath, blueprintId), cardFilePath(hostDirPath, blueprintId)]) {
    try {
      rmSync(path);
      deleted = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return deleted;
}

export function getHostCharacterCard(hostDirPath: string, cardId: string): CharacterCardV3 | undefined {
  const path = cardFilePath(hostDirPath, cardId);
  return existsSync(path) ? parseCharacterCardV3(readFileSync(path)) : undefined;
}

export function listHostCharacterCards(hostDirPath: string): { cardId: string; card: CharacterCardV3 }[] {
  const path = join(hostDirPath, "cards");
  if (!existsSync(path)) return [];
  return readdirSync(path, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(cardSuffix))
    .map((entry) => entry.name.slice(0, -cardSuffix.length))
    .sort()
    .flatMap((cardId) => {
      const card = getHostCharacterCard(hostDirPath, cardId);
      return card ? [{ cardId, card }] : [];
    });
}

export function saveHostCharacterCard(
  hostDirPath: string,
  cardInput: CharacterCardInput,
  cardId: string = randomUUID()
) {
  const result = sanitizeCharacterCardV3(parseCharacterCardV3(cardInput));
  writeJson(cardFilePath(hostDirPath, cardId), result.card);
  return { cardId: safeId(cardId), ...result };
}

export function deleteHostCharacterCard(hostDirPath: string, cardId: string): boolean {
  try {
    rmSync(cardFilePath(hostDirPath, cardId));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export interface InstantiateAgentOptions {
  instancesDirPath: string;
  hostDirPath?: string;
  blueprintId?: string;
  blueprint?: BlueprintOrCardInput;
  cardId?: string;
  card?: CharacterCardInput;
  slug?: string;
  infrastructure?: HostInfrastructureConfig;
  capabilitySlotOverrides?: CapabilitySlotOverrides;
  moduleOverrides?: CardModuleOverrides;
  onboardingCompleted?: boolean;
  createdAt?: string;
}

export function instantiateAgentFromBlueprint(options: InstantiateAgentOptions): InstanceDirectoryLayout {
  const hostDir = options.hostDirPath ?? join(options.instancesDirPath, "host");
  const rawSource =
    options.blueprint ??
    options.card ??
    (options.blueprintId ? getHostBlueprint(hostDir, options.blueprintId) : undefined) ??
    (options.cardId ? getHostCharacterCard(hostDir, options.cardId) : undefined);
  if (!rawSource) {
    throw new Error("An AgentBlueprint or CharacterCardV3 is required to instantiate an agent");
  }

  const parsedBlueprint = parseAgentBlueprint(rawSource);
  const { blueprint } = sanitizeAgentBlueprint(parsedBlueprint);
  const card = sanitizeCharacterCardV3(blueprintToCharacterCardV3(blueprint)).card;
  const cardExt = Ai0CardBlueprintExtensionV1Schema.parse(card.data.extensions["ai0.blueprint.v1"] ?? {});

  const derivedSlug = blueprint.display_name
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 80);
  const slug = safeId(options.slug ?? (derivedSlug || randomUUID()));
  const layout = new InstanceDirectoryLayout(join(resolve(options.instancesDirPath), slug + ".agent"));
  const infrastructure = options.infrastructure ?? readHostInfrastructureConfig(hostDir);
  const profiles = createDefaultInstanceProfileConfig(infrastructure);
  const config = createDefaultInstanceArchiveConfig(
    options.createdAt ?? new Date().toISOString(),
    blueprint.display_name
  );
  config.manifest.active_model_profile = profiles.defaultProfileId;
  const originId = options.blueprintId ?? options.cardId;
  if (originId !== undefined) {
    config.manifest.origin_blueprint_id = safeId(originId);
    config.manifest.origin_card_id = safeId(originId);
  }
  config.manifest.capability_slot_overrides =
    options.capabilitySlotOverrides ?? blueprint.capability_slot_overrides;
  config.manifest.module_overrides =
    options.moduleOverrides ?? cardExt.module_overrides;

  const studio = createDefaultConsoleStudioConfig(blueprint.display_name, options.onboardingCompleted);
  studio.agentStudio.coreSystemPrompt = [
    blueprint.description,
    blueprint.system_instructions,
    blueprint.post_history_instructions
  ]
    .filter(Boolean)
    .join("\n\n");
  studio.agentStudio.referenceBooks = (card.data.character_book?.entries ?? []).map((entry, index) => ({
    id: "ref-entry-" + index,
    title: typeof entry.name === "string" ? entry.name : "Reference entry",
    keys: z.array(z.string()).catch([]).parse(entry.keys),
    secondaryKeys: z.array(z.string()).catch([]).parse(entry.secondary_keys),
    priority: z.number().int().catch(80).parse(entry.priority),
    tokenBudget: 180,
    content: entry.content,
    enabled: entry.enabled !== false
  }));

  mkdirSync(dirname(layout.rootPath), { recursive: true });
  mkdirSync(layout.rootPath);
  try {
    writeInstanceArchiveConfig(layout.rootPath, config);
    writeInstanceProfileConfig(layout.rootPath, profiles);
    writeConsoleStudioConfig(layout.rootPath, studio);
    writeJson(layout.stateDescriptorsPath, blueprint.state_descriptors ?? []);
    writeJson(layout.blueprintPath, blueprint);
    writeJson(layout.characterCardPath, card);
  } catch (error) {
    rmSync(layout.rootPath, { recursive: true, force: true });
    throw error;
  }
  return layout;
}

export const instantiateAgentFromCard = instantiateAgentFromBlueprint;

export function exportInstanceToBlueprint(instanceDirPath: string): AgentBlueprintV1 {
  const layout = new InstanceDirectoryLayout(instanceDirPath);
  if (existsSync(layout.blueprintPath)) {
    return sanitizeAgentBlueprint(parseAgentBlueprint(readFileSync(layout.blueprintPath))).blueprint;
  }
  return blueprintFromCharacterCardV3(exportInstanceToCharacterCardV3(instanceDirPath));
}

export function exportInstanceToCharacterCardV3(instanceDirPath: string): CharacterCardV3 {
  const layout = new InstanceDirectoryLayout(instanceDirPath);
  if (existsSync(layout.characterCardPath)) {
    return sanitizeCharacterCardV3(parseCharacterCardV3(readFileSync(layout.characterCardPath))).card;
  }
  return blueprintToCharacterCardV3(exportInstanceToBlueprint(instanceDirPath));
}
