import {
  AgentBlueprintV1Schema,
  CharacterCardV3Schema,
  type AgentBlueprintV1,
  type CharacterCardV3
} from "@kernelbrand/protocol/character-card";

const BlueprintCardExtensionSchema = AgentBlueprintV1Schema.pick({
  capability_slot_overrides: true,
  state_descriptors: true
}).passthrough();

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

function extraFields(source: Record<string, unknown>, known: object) {
  return Object.fromEntries(Object.entries(source).filter(([key]) => !Object.hasOwn(known, key)));
}

export function instructionsFromFields(system: string, personality: string, scenario: string) {
  return [system, personality, scenario].map(part => part.trim()).filter(Boolean).join("\n\n");
}

export function defaultBlueprintId(name: string) {
  return `bp_${name.toLowerCase().replace(/[^a-z0-9_-]+/giu, "_").replace(/^_+|_+$/gu, "") || "imported"}`;
}

/** Use the decomposed card fields only while they match the blueprint's authoritative aggregate. */
export function blueprintInstructionFields(
  blueprint: Pick<AgentBlueprintV1, "system_instructions"> & Partial<Pick<AgentBlueprintV1, "extensions">>
) {
  const glue = asRecord(blueprint.extensions?.ccv3_fields);
  const { system_prompt, personality = "", scenario = "" } = glue;
  if (typeof system_prompt === "string" && typeof personality === "string" && typeof scenario === "string" &&
      instructionsFromFields(system_prompt, personality, scenario) === blueprint.system_instructions) {
    return { system_prompt, personality, scenario };
  }
  return { system_prompt: blueprint.system_instructions, personality: "", scenario: "" };
}

/** Carries unmapped card fields through the neutral blueprint along with their original namespaces. */
export function blueprintFromCharacterCardV3(
  rawCard: CharacterCardV3,
  blueprintId?: string
): AgentBlueprintV1 {
  const card = CharacterCardV3Schema.parse(structuredClone(rawCard));
  const id = blueprintId ?? defaultBlueprintId(card.data.name);
  const extension = BlueprintCardExtensionSchema.parse(card.data.extensions["kernelbrand.blueprint.v1"] ?? {});
  const envelope = extraFields(card, CharacterCardV3Schema.shape);
  const data = extraFields(card.data, CharacterCardV3Schema.shape.data.shape);
  const { character_book: _book, ccv3_fields: _fields, ...extensions } = card.data.extensions;
  const reserved = Object.fromEntries(Object.entries(card.data.extensions)
    .filter(([key]) => key === "ccv3_fields" || key === "character_book"));

  return AgentBlueprintV1Schema.parse({
    spec: "agent_blueprint_v1",
    spec_version: "1.0",
    blueprint_id: id,
    display_name: card.data.name,
    description: card.data.description,
    system_instructions: instructionsFromFields(card.data.system_prompt, card.data.personality, card.data.scenario),
    post_history_instructions: card.data.post_history_instructions,
    opening_utterance: card.data.first_mes,
    alternate_openings: card.data.alternate_greetings,
    capability_slot_overrides: extension.capability_slot_overrides,
    state_descriptors: extension.state_descriptors,
    tags: card.data.tags,
    author: card.data.creator,
    version: card.data.character_version || "1.0.0",
    extensions: {
      ...extensions,
      ...(card.data.character_book ? { character_book: structuredClone(card.data.character_book) } : {}),
      ccv3_fields: {
        personality: card.data.personality,
        scenario: card.data.scenario,
        mes_example: card.data.mes_example,
        creator_notes: card.data.creator_notes,
        system_prompt: card.data.system_prompt,
        character_version: card.data.character_version,
        ...(Object.keys(envelope).length ? { envelope } : {}),
        ...(Object.keys(data).length ? { data } : {}),
        ...(Object.keys(reserved).length ? { reserved } : {})
      }
    }
  });
}

export function blueprintToCharacterCardV3(blueprintInput: AgentBlueprintV1): CharacterCardV3 {
  const bp = AgentBlueprintV1Schema.parse(structuredClone(blueprintInput));
  const rawExtensions = structuredClone(bp.extensions);
  const ccv3Fields = asRecord(rawExtensions.ccv3_fields);
  const characterBook = rawExtensions.character_book;
  delete rawExtensions.ccv3_fields;
  delete rawExtensions.character_book;
  const reserved = asRecord(ccv3Fields.reserved);
  for (const key of ["character_book", "ccv3_fields"]) {
    if (Object.hasOwn(reserved, key)) rawExtensions[key] = reserved[key];
  }
  const instructionFields = blueprintInstructionFields(bp);
  const { character_version } = ccv3Fields;

  const originalBinding = asRecord(rawExtensions["kernelbrand.blueprint.v1"]);
  if (Object.hasOwn(rawExtensions, "kernelbrand.blueprint.v1") || Object.keys(bp.capability_slot_overrides).length || bp.state_descriptors.length) {
    rawExtensions["kernelbrand.blueprint.v1"] = {
      ...originalBinding,
      ...(Object.hasOwn(originalBinding, "capability_slot_overrides") || Object.keys(bp.capability_slot_overrides).length
        ? { capability_slot_overrides: bp.capability_slot_overrides } : {}),
      ...(Object.hasOwn(originalBinding, "state_descriptors") || bp.state_descriptors.length
        ? { state_descriptors: bp.state_descriptors } : {})
    };
  }

  return CharacterCardV3Schema.parse({
    ...asRecord(ccv3Fields.envelope),
    spec: "chara_card_v3",
    spec_version: "3.0",
    data: {
      ...asRecord(ccv3Fields.data),
      name: bp.display_name,
      description: bp.description,
      ...instructionFields,
      first_mes: bp.opening_utterance,
      mes_example: ccv3Fields.mes_example ?? "",
      creator_notes: ccv3Fields.creator_notes ?? "",
      post_history_instructions: bp.post_history_instructions,
      alternate_greetings: bp.alternate_openings,
      tags: bp.tags,
      creator: bp.author,
      character_version: character_version === "" && bp.version === "1.0.0" ? "" : bp.version,
      ...(characterBook ? { character_book: characterBook } : {}),
      extensions: rawExtensions
    }
  });
}
