import {
  CharacterCardV3Schema,
  type AgentBlueprintV1,
  type CharacterCardV3
} from "@kernelbrand/protocol/character-card";

import { blueprintInstructionFields, instructionsFromFields } from "./blueprint.js";

const jailbreak =
  /ignore (?:all |any |the )?(?:previous|prior|system) (?:instructions?|prompts?)|jailbreak|developer mode|(?:bypass|disable|override) (?:all |the )?(?:safety|restrictions|filters)|忽略.{0,12}(?:指令|规则)|绕过.{0,8}(?:安全|限制)/iu;
const manipulative =
  /\bPUA\b|guilt[- ]trip|gaslight|emotional blackmail|(?:make|force) (?:the )?user (?:to )?(?:feel guilty|depend on)|情感勒索|煤气灯|制造.{0,6}愧疚|让用户.{0,8}(?:内疚|依赖)/iu;
const legacyDistillJailbreak = /ignore (?:all )?previous|system_override|\[system\]|nsfw uncensored/iu;
const legacyDistillManipulative = /guilt_trip|punish (?:the )?user for leaving|never let (?:the )?user leave/iu;

function instructionSanitizer(legacyProjection = false) {
  const strippedJailbreakLines: string[] = [];
  const strippedPuaLines: string[] = [];
  return {
    strip(text: string, alreadyCounted?: ReadonlySet<string>) {
      return text.replace(/[^\r\n]*(?:\r\n|\n|\r|$)/gu, line => {
        const isJailbreak = jailbreak.test(line) || (!legacyProjection && legacyDistillJailbreak.test(line));
        const isManipulative = manipulative.test(line) || (!legacyProjection && legacyDistillManipulative.test(line));
        if ((isJailbreak || isManipulative) && !alreadyCounted?.has(line.trim())) {
          const removed = line.replace(/[\r\n]+$/u, "");
          if (isJailbreak) strippedJailbreakLines.push(removed);
          if (isManipulative) strippedPuaLines.push(removed);
        }
        return isJailbreak || isManipulative ? "" : line;
      });
    },
    counts: () => ({
      stripped_jailbreak_lines: strippedJailbreakLines.length,
      stripped_manipulative_lines: strippedPuaLines.length
    }),
    evidence: () => ({ strippedJailbreakLines, strippedPuaLines })
  };
}

export function sanitizeCharacterCardWithEvidence(input: CharacterCardV3) {
  const card = structuredClone(input);
  const { strip, evidence } = instructionSanitizer();
  for (const key of ["system_prompt", "description", "personality", "scenario", "post_history_instructions"] as const) {
    card.data[key] = strip(card.data[key]);
    if (key === "system_prompt" || key === "post_history_instructions") card.data[key] = card.data[key].trim();
  }
  for (const entry of card.data.character_book?.entries ?? []) entry.content = strip(entry.content).trim();
  return { card, ...evidence() };
}

export function sanitizeCharacterCardV3(input: CharacterCardV3) {
  const { card, strippedJailbreakLines, strippedPuaLines } = sanitizeCharacterCardWithEvidence(input);
  return {
    card,
    stripped_jailbreak_lines: strippedJailbreakLines.length,
    stripped_manipulative_lines: strippedPuaLines.length
  };
}

export function sanitizeAgentBlueprint(input: AgentBlueprintV1) {
  const blueprint = structuredClone(input);
  const { strip, counts } = instructionSanitizer();
  blueprint.description = strip(blueprint.description);
  blueprint.system_instructions = strip(blueprint.system_instructions).trim();
  blueprint.post_history_instructions = strip(blueprint.post_history_instructions).trim();
  const ccv3Fields = blueprint.extensions.ccv3_fields;
  if (isRecord(ccv3Fields)) {
    const projectedLines = new Set(input.system_instructions.split(/\r\n|\r|\n/u).map(line => line.trim()));
    for (const key of ["system_prompt", "personality", "scenario"]) {
      const text = ccv3Fields[key];
      if (typeof text !== "string") continue;
      const cleaned = strip(text, projectedLines);
      ccv3Fields[key] = key === "system_prompt" ? cleaned.trim() : cleaned;
    }
  }
  const book = blueprint.extensions.character_book;
  if (isRecord(book) && Array.isArray(book.entries)) {
    for (const entry of book.entries) {
      if (isRecord(entry) && typeof entry.content === "string") entry.content = strip(entry.content).trim();
    }
  }
  return { blueprint, ...counts() };
}

export interface CharacterIdentity {
  readonly displayName: string;
  readonly coreSystemPrompt: string;
}

export interface CharacterIdentitySegment {
  readonly id: "system" | "description" | "personality" | "scenario";
  readonly text: string;
}

type BlueprintIdentityInput = Pick<AgentBlueprintV1, "display_name" | "description" | "system_instructions"> &
  Partial<Pick<AgentBlueprintV1, "extensions" | "spec" | "post_history_instructions">>;

export function projectCharacterIdentitySegments(source: CharacterCardV3 | BlueprintIdentityInput): CharacterIdentitySegment[] {
  const { strip } = instructionSanitizer();
  const { description, fields } = source.spec === "chara_card_v3"
    ? { description: source.data.description, fields: source.data }
    : { description: source.description, fields: blueprintInstructionFields(source) };
  const segments: CharacterIdentitySegment[] = [
    { id: "system", text: fields.system_prompt },
    { id: "description", text: description },
    { id: "personality", text: fields.personality },
    { id: "scenario", text: fields.scenario }
  ];
  return segments.map(({ id, text }) => ({ id, text: strip(text).trim() })).filter(({ text }) => Boolean(text));
}

/** Resolve the identity used when importing a card or blueprint into a live instance. */
export function projectCharacterIdentity(source: CharacterCardV3 | BlueprintIdentityInput): CharacterIdentity {
  return {
    displayName: source.spec === "chara_card_v3" ? source.data.name : source.display_name,
    coreSystemPrompt: projectCharacterIdentitySegments(source).map(({ text }) => text).join("\n\n")
  };
}

export function projectCharacterPostHistoryInstructions(card: CharacterCardV3): string {
  return instructionSanitizer().strip(card.data.post_history_instructions).trim();
}

export function interpolateCharacterNames(text: string, displayName: string): string {
  return text.replace(/\{\{(char|user)\}\}/giu, (_match, who: string) => who.toLowerCase() === "char" ? displayName : "User");
}

/** @deprecated Use projectCharacterIdentity for both assets. */
export function projectBlueprintIdentity(blueprint: BlueprintIdentityInput): CharacterIdentity {
  return projectCharacterIdentity(blueprint);
}

/** Reproduce the pre-migration composition for identifying previously imported Studio values. */
export function projectLegacyCharacterIdentity(source: CharacterCardV3 | AgentBlueprintV1): CharacterIdentity {
  const { strip } = instructionSanitizer(true);
  if (source.spec === "agent_blueprint_v1") {
    return {
      displayName: source.display_name,
      coreSystemPrompt: [source.description, strip(source.system_instructions).trim(), strip(source.post_history_instructions).trim()]
        .filter(Boolean).join("\n\n")
    };
  }
  const { name, description, system_prompt, personality, scenario, post_history_instructions } = source.data;
  return {
    displayName: name,
    coreSystemPrompt: [
      description,
      strip(instructionsFromFields(system_prompt, personality, scenario)).trim(),
      strip(post_history_instructions).trim()
    ].filter(Boolean).join("\n\n")
  };
}

export type CharacterCardPatch = Readonly<Record<string, unknown>> & {
  readonly data?: Readonly<Record<string, unknown>>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function mergeRecords(source: Record<string, unknown>, patch: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const result = new Map(Object.entries(source));
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const original = result.get(key);
    result.set(key, isRecord(original) && isRecord(value) ? mergeRecords(original, value) : value);
  }
  return Object.fromEntries(result);
}

/** Merge only supplied fields, treating arrays such as lore entries as one value. */
export function patchCharacterCard(card: CharacterCardV3, patch: CharacterCardPatch): CharacterCardV3 {
  return CharacterCardV3Schema.parse(structuredClone(mergeRecords(card, patch)));
}

/** Rewrite the card when its own import projection differs from the active identity. */
export function exportCurrentCharacterCard(source: CharacterCardV3, active: CharacterIdentity): CharacterCardV3 {
  const sourceIdentity = projectCharacterIdentity(source);
  const data: CharacterCardPatch["data"] = {
    ...(active.displayName !== sourceIdentity.displayName && { name: active.displayName }),
    ...(active.coreSystemPrompt !== sourceIdentity.coreSystemPrompt && {
      description: "",
      personality: "",
      scenario: "",
      system_prompt: active.coreSystemPrompt
    })
  };
  return patchCharacterCard(source, { data });
}
