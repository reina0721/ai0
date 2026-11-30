import {
  DistilledSillyTavernCardV1Schema,
  type CharacterCardV3,
  type DistilledSillyTavernCardV1
} from "@kernelbrand/protocol/character-card";
import { projectCharacterIdentity, sanitizeCharacterCardWithEvidence, type CharacterIdentity } from "./character.js";
import { parseCharacterCardV3, type CharacterCardInput } from "./codec.js";

export interface CharacterCardDistillation {
  readonly card: CharacterCardV3;
  readonly identity: CharacterIdentity;
  readonly voiceExemplars: DistilledSillyTavernCardV1["voice_exemplars"];
  readonly loreEntries: DistilledSillyTavernCardV1["lore_entries"];
  readonly strippedJailbreakLines: string[];
  readonly strippedPuaLines: string[];
}

export function distillSillyTavernCard(input: CharacterCardInput): CharacterCardDistillation {
  const sanitized = sanitizeCharacterCardWithEvidence(parseCharacterCardV3(input));
  const { card } = sanitized;
  const voiceExemplars = [card.data.mes_example, card.data.first_mes]
    .flatMap(example => example.split(/<START>/iu))
    .map(text => text.trim())
    .filter(Boolean)
    .map(text => ({
      text,
      scene_tags: [...text.matchAll(/\[([^\]]+)\]/gu)].map(match => match[1]!.trim()).filter(Boolean)
    }));
  return {
    ...sanitized,
    identity: projectCharacterIdentity(card),
    voiceExemplars,
    loreEntries: card.data.character_book?.entries ?? []
  };
}

/** Keep the original facet response while carrying a complete card for consumers that support it. */
export function toDistilledSillyTavernCardV1(result: CharacterCardDistillation): DistilledSillyTavernCardV1 {
  const { card, voiceExemplars, loreEntries, strippedJailbreakLines, strippedPuaLines } = result;
  return {
    identity_dna: { name: card.data.name, description: card.data.description, personality: card.data.personality },
    voice_exemplars: voiceExemplars,
    lore_entries: loreEntries,
    stripped_jailbreak_lines: strippedJailbreakLines,
    stripped_pua_lines: strippedPuaLines,
    clean: card.data,
    card
  };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function compatibleCard(result: DistilledSillyTavernCardV1): CharacterCardInput {
  if (result.card) return result.card;
  const envelope = record(result.clean.data);
  const data = envelope ?? result.clean;
  const book = record(data.character_book);
  const fields = {
    ...data,
    name: [data.name, data.char_name, result.identity_dna.name].find(value => typeof value === "string" && value.trim()) ?? "Agent",
    description: data.description ?? data.char_persona ?? result.identity_dna.description,
    personality: data.personality ?? result.identity_dna.personality,
    ...(book || result.lore_entries.length > 0 ? {
      character_book: {
        ...book,
        entries: result.lore_entries.map(entry => ({ ...entry, content: String(entry.content ?? "") }))
      }
    } : {})
  };
  return envelope ? { ...result.clean, data: fields } : fields;
}

function appendEvidence(previous: string[], current: string[]) {
  const seen = new Set(previous);
  return [...previous, ...current.filter(line => !seen.has(line))];
}

/** Read third-party v1 results that only expose the flat clean fields and identity. */
export function fromDistilledSillyTavernCardV1(input: unknown): CharacterCardDistillation {
  const previous = DistilledSillyTavernCardV1Schema.parse(input);
  const result = distillSillyTavernCard(compatibleCard(previous));
  return {
    ...result,
    voiceExemplars: previous.voice_exemplars,
    strippedJailbreakLines: appendEvidence(previous.stripped_jailbreak_lines, result.strippedJailbreakLines),
    strippedPuaLines: appendEvidence(previous.stripped_pua_lines, result.strippedPuaLines)
  };
}
