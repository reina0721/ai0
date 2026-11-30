import {
  AgentBlueprintV1Schema,
  CharacterCardV3Schema,
  type AgentBlueprintV1,
  type CharacterCardV3
} from "@kernelbrand/protocol/character-card";
import { parse as parseYaml } from "yaml";
import { blueprintFromCharacterCardV3, blueprintToCharacterCardV3, defaultBlueprintId } from "./blueprint.js";

export type BlueprintOrCardInput = string | Uint8Array | Record<string, unknown>;
export type CharacterCardInput = BlueprintOrCardInput;

export interface SerializeCharacterCardOptions {
  readonly format?: "json" | "markdown";
}

const nativeBlueprint = AgentBlueprintV1Schema.passthrough();
const markdownBoundary = /^---[\t ]*\r?\n([\s\S]*?)\r?\n---[\t ]*(?:\r?\n([\s\S]*))?$/u;
const studioExtension = "kernelbrand.studio.v1";
const legacyStudioFields = [
  "exported_at", "avatar_emoji", "tagline", "primary_role", "public_role", "work_venue_role",
  "auto_switch_by_venue", "ontological_mode", "signature_phrases", "banned_cliches", "style_exemplars",
  "continuous_dynamics_policy", "schedule_anchors", "prompt_bricks", "reference_books", "skills", "eca_flows"
];

function readRecord(value: unknown): Record<string, unknown> {
  if (!value || Object.prototype.toString.call(value) !== "[object Object]") {
    throw new TypeError("Expected a character card or agent blueprint object");
  }
  return value as Record<string, unknown>;
}

function readInput(input: BlueprintOrCardInput): Record<string, unknown> {
  if (typeof input !== "string" && !(input instanceof Uint8Array)) return readRecord(structuredClone(input));
  const text = typeof input === "string" ? input : new TextDecoder("utf-8", { fatal: true }).decode(input);
  const source = text.trim();
  if (!/^---[\t ]*\r?\n/u.test(source)) return readRecord(JSON.parse(source));

  const match = markdownBoundary.exec(source);
  if (!match) throw new SyntaxError("Unclosed character card Markdown frontmatter");
  const fields = readRecord(parseYaml(match[1]!));
  if (fields.data || fields.spec === "agent_blueprint_v1" || fields.schema === "kernelbrand.agent_blueprint.v1") return fields;
  return { ...fields, description: fields.description ?? match[2]?.trim() ?? "" };
}

function parseBlueprintRecord(record: Record<string, unknown>): AgentBlueprintV1 | undefined {
  if (record.spec === "agent_blueprint_v1") return nativeBlueprint.parse(record);
  if (record.spec !== undefined || record.schema !== "kernelbrand.agent_blueprint.v1") return;

  const displayName = record.display_name ?? record.name;
  const instructions = record.system_instructions ?? record.core_system_prompt;
  const extensions = readRecord(record.extensions ?? {});
  const legacyStudio = Object.fromEntries(legacyStudioFields.filter(key => Object.hasOwn(record, key)).map(key => [key, record[key]]));
  const hasLegacyStudio = Object.keys(legacyStudio).length > 0;
  return nativeBlueprint.parse({
    spec: "agent_blueprint_v1",
    spec_version: "1.0",
    blueprint_id: record.blueprint_id ?? defaultBlueprintId(typeof displayName === "string" ? displayName : ""),
    display_name: displayName,
    description: record.description === instructions ? "" : record.description,
    system_instructions: instructions,
    post_history_instructions: record.post_history_instructions,
    opening_utterance: record.opening_utterance,
    alternate_openings: record.alternate_openings,
    capability_slot_overrides: record.capability_slot_overrides,
    state_descriptors: record.state_descriptors,
    embodiment_anchors: record.embodiment_anchors,
    default_skill_ids: record.default_skill_ids,
    default_tool_allowlist: record.default_tool_allowlist,
    tags: record.tags,
    author: record.author,
    version: record.version,
    extensions: {
      ...extensions,
      ...(hasLegacyStudio && { [studioExtension]: { ...readRecord(extensions[studioExtension] ?? {}), ...legacyStudio } })
    }
  });
}

function parseCardRecord(card: Record<string, unknown>): CharacterCardV3 {
  if (card.spec === "chara_card_v3") return CharacterCardV3Schema.parse(card);
  if (card.spec !== undefined && card.spec !== "chara_card_v2") {
    throw new TypeError("Unsupported character card format");
  }
  if (card.spec === "chara_card_v2" && card.spec_version !== undefined && card.spec_version !== "2.0") {
    throw new TypeError("Unsupported Character Card V2 version");
  }
  if (card.spec === undefined && card.spec_version !== undefined &&
      card.spec_version !== "1.0" && card.spec_version !== "2.0" && card.spec_version !== "3.0") {
    throw new TypeError("Unsupported character card version");
  }

  const data = readRecord(card.data ?? card);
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

/** Parses a CCv3, legacy card or kernelbrand blueprint from text, UTF-8 bytes or an object. */
export function parseCharacterCardV3(input: CharacterCardInput): CharacterCardV3 {
  const record = readInput(input);
  const blueprint = parseBlueprintRecord(record);
  return blueprint ? blueprintToCharacterCardV3(blueprint) : parseCardRecord(record);
}

/** Parses an kernelbrand blueprint directly or projects a character card into one. */
export function parseAgentBlueprint(input: BlueprintOrCardInput): AgentBlueprintV1 {
  const record = readInput(input);
  return parseBlueprintRecord(record) ?? blueprintFromCharacterCardV3(parseCardRecord(record));
}

/** Markdown embeds the complete JSON envelope as valid YAML 1.2 frontmatter. */
export function serializeCharacterCard(card: CharacterCardV3, options: SerializeCharacterCardOptions = {}): string {
  const json = JSON.stringify(CharacterCardV3Schema.parse(card), null, 2);
  switch (options.format ?? "json") {
    case "json":
      return json + "\n";
    case "markdown":
      return "---\n" + json + "\n---\n";
    default:
      throw new TypeError("Unsupported character card serialization format");
  }
}
