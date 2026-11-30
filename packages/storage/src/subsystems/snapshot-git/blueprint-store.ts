import { readInstanceSourceBlueprint, readStoredSourceCard } from "./instance-source-card.js";
import { atomicWriteJson } from "./atomic-file.js";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  type AgentBlueprintV1,
  type CapabilitySlotOverrides,
  type CharacterCardV3,
  type HostInfrastructureConfig
} from "@kernelbrand/protocol";
import {
  CharacterLibrary,
  blueprintFromCharacterCardV3,
  sanitizeAgentBlueprint,
  sanitizeCharacterCardV3
} from "@kernelbrand/character-card";
import { parseAgentBlueprint, parseCharacterCardV3 } from "@kernelbrand/character-card/node";
import { z } from "zod";
import {
  createDefaultConsoleStudioConfig,
  getConsoleStudioConfigPath,
  readConsoleStudioConfig,
  setStudioCharacterCard,
  writeConsoleStudioConfig
} from "./console-studio-config.js";
import { readHostInfrastructureConfig } from "./host-infrastructure-store.js";
import { createDefaultInstanceArchiveConfig, InstanceDirectoryLayout, readInstanceArchiveConfig, writeInstanceArchiveConfig } from "./instance-directory.js";

import { createDefaultInstanceProfileConfig, writeInstanceProfileConfig } from "./instance-profile-store.js";

const HostOwnerClaimSchema = z.object({
  claimed: z.boolean(),
  claimedAt: z.string().datetime({ offset: true }).optional(),
  deploymentMode: z.enum(["local_sovereign", "public_hosted_strict"]),
  ownerTokenHash: z.string().min(1).optional()
});
export type HostOwnerClaim = z.infer<typeof HostOwnerClaimSchema>;
export type BlueprintOrCardInput = string | Uint8Array | Record<string, unknown>;
export type CharacterCardInput = BlueprintOrCardInput;

export { parseAgentBlueprint, parseCharacterCardV3 } from "@kernelbrand/character-card/node";
export { sanitizeAgentBlueprint, sanitizeCharacterCardV3 } from "@kernelbrand/character-card";

const blueprintSuffix = ".blueprint.json";
const cardSuffix = ".ccv3.json";

export function readHostOwnerClaim(hostDirPath: string): HostOwnerClaim {
  const path = join(hostDirPath, "owner_claim.json");
  return existsSync(path)
    ? HostOwnerClaimSchema.parse(JSON.parse(readFileSync(path, "utf8")))
    : { claimed: false, deploymentMode: "local_sovereign" };
}

export function writeHostOwnerClaim(hostDirPath: string, claim: HostOwnerClaim): HostOwnerClaim {
  const validated = HostOwnerClaimSchema.parse(claim);
  atomicWriteJson(join(hostDirPath, "owner_claim.json"), validated);
  return validated;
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
  const source = getHostBlueprintSource(hostDirPath, blueprintId);
  return source === undefined ? undefined : parseAgentBlueprint(source);
}

function getHostBlueprintSource(hostDirPath: string, blueprintId: string) {
  const path = blueprintFilePath(hostDirPath, blueprintId);
  return existsSync(path) ? readFileSync(path) : getHostCharacterCard(hostDirPath, blueprintId);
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
  atomicWriteJson(blueprintFilePath(hostDirPath, blueprintId), sanitized.blueprint);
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

function hostCharacterLibrary(hostDirPath: string): CharacterLibrary {
  return new CharacterLibrary({
    ids() {
      const path = join(hostDirPath, "cards");
      try {
        return readdirSync(path, { withFileTypes: true })
          .filter((entry) => entry.isFile() && entry.name.endsWith(cardSuffix))
          .map((entry) => entry.name.slice(0, -cardSuffix.length));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
    },
    read(cardId) {
      const path = cardFilePath(hostDirPath, cardId);
      let source: Uint8Array;
      try {
        source = readFileSync(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
      return parseCharacterCardV3(source);
    },
    write(cardId, card) {
      atomicWriteJson(cardFilePath(hostDirPath, cardId), card);
    },
    remove(cardId) {
      try {
        rmSync(cardFilePath(hostDirPath, cardId));
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
      }
    }
  });
}

export function getHostCharacterCard(hostDirPath: string, cardId: string): CharacterCardV3 | undefined {
  return hostCharacterLibrary(hostDirPath).get(cardId);
}

export function listHostCharacterCards(hostDirPath: string): { cardId: string; card: CharacterCardV3 }[] {
  return hostCharacterLibrary(hostDirPath).list();
}

export function saveHostCharacterCard(
  hostDirPath: string,
  cardInput: CharacterCardInput,
  cardId: string = randomUUID()
) {
  const result = sanitizeCharacterCardV3(parseCharacterCardV3(cardInput));
  const card = hostCharacterLibrary(hostDirPath).save(cardId, result.card);
  return { cardId, ...result, card };
}

export function deleteHostCharacterCard(hostDirPath: string, cardId: string): boolean {
  return hostCharacterLibrary(hostDirPath).delete(cardId);
}

export interface InstantiateAgentOptions {
  instancesDirPath: string;
  hostDirPath?: string;
  blueprintId?: string;
  blueprint?: BlueprintOrCardInput;
  cardId?: string;
  card?: CharacterCardInput;
  slug?: string;
  avatarEmoji?: string;
  infrastructure?: HostInfrastructureConfig;
  capabilitySlotOverrides?: CapabilitySlotOverrides;
  onboardingCompleted?: boolean;
  createdAt?: string;
}

export function instantiateAgentFromBlueprint(options: InstantiateAgentOptions): InstanceDirectoryLayout {
  const hostDir = options.hostDirPath ?? join(options.instancesDirPath, "host");
  const rawSource =
    options.blueprint ??
    options.card ??
    (options.blueprintId ? getHostBlueprintSource(hostDir, options.blueprintId) : undefined) ??
    (options.cardId ? getHostCharacterCard(hostDir, options.cardId) : undefined);
  if (!rawSource) {
    throw new Error("An AgentBlueprint or CharacterCardV3 is required to instantiate an agent");
  }

  const parsedBlueprint = parseAgentBlueprint(rawSource);
  const { blueprint } = sanitizeAgentBlueprint(parsedBlueprint);
  const card = sanitizeCharacterCardV3(parseCharacterCardV3(rawSource)).card;

  const derivedSlug = blueprint.display_name
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 80);
  const slug = safeId(options.slug ?? (derivedSlug || randomUUID()));
  const instancesRoot = resolve(options.instancesDirPath);
  let layout = new InstanceDirectoryLayout(join(instancesRoot, slug + ".agent"));
  const infrastructure = options.infrastructure ?? readHostInfrastructureConfig(hostDir);
  const profiles = createDefaultInstanceProfileConfig(infrastructure, hostDir);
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

  const studio = createDefaultConsoleStudioConfig(card.data.name, options.onboardingCompleted);
  setStudioCharacterCard(studio, card);
  if (options.avatarEmoji) studio.agentStudio.avatarEmoji = options.avatarEmoji;

  mkdirSync(instancesRoot, { recursive: true });
  try {
    mkdirSync(layout.rootPath);
  } catch (error) {
    if (options.slug || !options.cardId || (error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    layout = new InstanceDirectoryLayout(join(instancesRoot, slug + "-" + randomUUID().slice(0, 8) + ".agent"));
    mkdirSync(layout.rootPath);
  }
  try {
    writeInstanceArchiveConfig(layout.rootPath, config);
    writeInstanceProfileConfig(layout.rootPath, profiles);
    writeConsoleStudioConfig(layout.rootPath, studio);
    atomicWriteJson(layout.stateDescriptorsPath, blueprint.state_descriptors ?? []);
    atomicWriteJson(layout.blueprintPath, blueprint);
    atomicWriteJson(layout.characterCardPath, card);
  } catch (error) {
    rmSync(layout.rootPath, { recursive: true, force: true });
    throw error;
  }
  return layout;
}

export function exportInstanceToBlueprint(instanceDirPath: string): AgentBlueprintV1 {
  const layout = new InstanceDirectoryLayout(instanceDirPath);
  return readInstanceSourceBlueprint(layout) ?? sanitizeAgentBlueprint(blueprintFromCharacterCardV3(readInstanceSourceCard(layout))).blueprint;
}

function readInstanceSourceCard(layout: InstanceDirectoryLayout): CharacterCardV3 {
  const source = readStoredSourceCard(layout);
  if (source) return source;
  const { identity } = readInstanceArchiveConfig(layout.rootPath);
  return parseCharacterCardV3({
    spec: "chara_card_v3",
    spec_version: "3.0",
    data: { name: identity.display_name, description: identity.core_values.join("\n") }
  });
}

export function exportInstanceToCharacterCardV3(
  instanceDirPath: string,
  options: { view?: "source" | "current" } = {}
): CharacterCardV3 {
  const layout = new InstanceDirectoryLayout(instanceDirPath);
  if (options.view === "current" && existsSync(getConsoleStudioConfigPath(instanceDirPath))) {
    const { currentCharacterCard } = readConsoleStudioConfig(instanceDirPath).agentStudio;
    if (currentCharacterCard) return currentCharacterCard;
  }
  return readInstanceSourceCard(layout);
}
