import { describe, expect, it } from "vitest";
import { parseAgentBlueprint, parseCharacterCardV3, serializeCharacterCard } from "./codec.js";

const card = {
  spec: "chara_card_v3",
  spec_version: "3.0",
  future_envelope: { provenance: null },
  data: {
    name: "枫桥",
    description: "  First line\n---\r\n第二行\n\n",
    personality: "Methodical",
    scenario: "Review a migration",
    system_prompt: "Verify the input.",
    character_book: {
      scan_depth: 3,
      entries: [{ content: "An entry", keys: ["intro"], custom_priority: 17 }]
    },
    extensions: { "shared.example": { values: [null, 0, true, "\n- value: 文本"] } },
    source: ["https://example.invalid/card"],
    group_only_greetings: ["大家好"],
    future_fields: { nested: ["preserve", false] }
  }
};

describe("portable character card codec", () => {
  it("reads JSON, object, Markdown, UTF-8 bytes and nonzero-offset byte views", () => {
    const canonical = parseCharacterCardV3(card);
    const json = JSON.stringify(card);
    const text = new TextEncoder().encode("x\uFEFF" + json + "y").subarray(1, -1);
    expect(parseCharacterCardV3(json)).toEqual(canonical);
    expect(parseCharacterCardV3(text)).toEqual(canonical);
    expect(parseCharacterCardV3(serializeCharacterCard(canonical, { format: "markdown" }))).toEqual(canonical);
    expect(canonical).toMatchObject(card);
  });

  it("round-trips unknown JSON fields and preserves multiline codes and whitespace", () => {
    const parsed = parseCharacterCardV3(card);
    const json = serializeCharacterCard(parsed);
    const markdown = serializeCharacterCard(parsed, { format: "markdown" });
    expect(JSON.parse(json)).toEqual(parsed);
    expect(markdown.startsWith("---\n")).toBe(true);
    expect(parseCharacterCardV3(markdown)).toEqual(parsed);
    expect(parseCharacterCardV3(markdown).data.description).toBe(card.data.description);
    expect(parseCharacterCardV3(markdown.replace(/\n/gu, "\r\n"))).toEqual(parsed);
  });

  it("keeps parsed objects isolated from other calls and their object input", () => {
    const first = parseCharacterCardV3(card);
    first.data.alternate_greetings.push("First only");
    const extension = first.data.extensions["shared.example"] as { values: unknown[] };
    extension.values.push("First only");

    const second = parseCharacterCardV3(card);
    expect(second.data.alternate_greetings).toEqual([]);
    expect(second.data.extensions["shared.example"]).toEqual({ values: [null, 0, true, "\n- value: 文本"] });
  });

  it("maps the legacy JSON aliases and keeps a legacy Markdown body as the fallback description", () => {
    expect(parseCharacterCardV3(`---
char_name: Archive Keeper
world_scenario: At the docks
char_greeting: Welcome in
example_dialogue: A short example
custom_field:
  flags: [yes, no]
---

This comes from the Markdown body.
`)).toMatchObject({
      spec: "chara_card_v3", spec_version: "3.0",
      data: {
        name: "Archive Keeper", description: "This comes from the Markdown body.",
        scenario: "At the docks", first_mes: "Welcome in", mes_example: "A short example",
        custom_field: { flags: ["yes", "no"] }
      }
    });
    expect(parseCharacterCardV3(`---
name: Named card
description: In the header
---
Not the description
`).data.description).toBe("In the header");
    expect(parseCharacterCardV3({
      spec: "chara_card_v2",
      spec_version: "2.0",
      legacy_metadata: { preserve: true },
      data: { char_name: "Old card", char_persona: "Description from V1 aliases" }
    })).toMatchObject({
      spec: "chara_card_v3", spec_version: "3.0", legacy_metadata: { preserve: true },
      data: { name: "Old card", description: "Description from V1 aliases" }
    });
  });

  it("reads native blueprint and character card inputs with the shared converters", () => {
    const native = {
      spec: "agent_blueprint_v1",
      spec_version: "1.0",
      display_name: "Native Blueprint",
      blueprint_id: "same-id",
      system_instructions: "Check first.",
      extensions: { "shared.example": { arbitrary: "data" } },
      future_blueprint_fields: { checked: 1 }
    };
    expect(parseAgentBlueprint(native)).toMatchObject(native);
    expect(parseAgentBlueprint(`---\n${JSON.stringify(native)}\n---\nUnrelated Markdown body`)).toMatchObject(native);
    expect(parseCharacterCardV3(native)).toMatchObject({
      data: { name: "Native Blueprint", system_prompt: "Check first.", extensions: native.extensions }
    });
    expect(parseAgentBlueprint(new TextEncoder().encode(JSON.stringify(card)))).toMatchObject({
      spec: "agent_blueprint_v1", spec_version: "1.0", display_name: card.data.name,
      description: card.data.description, system_instructions: "Verify the input.\n\nMethodical\n\nReview a migration"
    });
  });

  it("normalizes older published templates and keeps their studio fields in a named extension", () => {
    const legacy = {
      schema: "kernelbrand.agent_blueprint.v1", display_name: "Legacy Role", description: "Legacy system.",
      core_system_prompt: "Legacy system.", primary_role: "assistant", signature_phrases: ["Verified."],
      extensions: { "kernelbrand.studio.v1": { future: true }, "third_party.voice": { speed: 1 } },
      private_memories: ["this field never formed part of a role template"]
    };
    const blueprint = parseAgentBlueprint(JSON.stringify(legacy));
    expect(blueprint).toMatchObject({
      spec: "agent_blueprint_v1", spec_version: "1.0", blueprint_id: "bp_legacy_role",
      display_name: "Legacy Role", description: "", system_instructions: "Legacy system.",
      extensions: {
        "kernelbrand.studio.v1": { primary_role: "assistant", signature_phrases: ["Verified."], future: true },
        "third_party.voice": { speed: 1 }
      }
    });
    expect(blueprint).not.toHaveProperty("private_memories");
    expect(parseCharacterCardV3(legacy).data).toMatchObject({
      name: blueprint.display_name, description: "", system_prompt: blueprint.system_instructions,
      extensions: blueprint.extensions
    });
    expect(parseAgentBlueprint({ schema: legacy.schema, name: "Old setup", description: "An old prompt" })).toMatchObject({
      display_name: "Old setup", description: "An old prompt", system_instructions: ""
    });
  });

  it("reports malformed input and version errors without treating them as legacy cards", () => {
    expect(() => parseCharacterCardV3({ ...card, spec_version: "3.1" })).toThrow(/spec_version/u);
    expect(() => parseCharacterCardV3({ ...card, spec: undefined, spec_version: "3.1" })).toThrow("Unsupported character card version");
    expect(() => parseCharacterCardV3({ ...card, spec: "chara_card_v4" })).toThrow("Unsupported character card format");
    expect(() => parseCharacterCardV3({ ...card, spec: "chara_card_v2", spec_version: "4.0" })).toThrow("Unsupported Character Card V2 version");
    expect(() => parseAgentBlueprint({ spec: "agent_blueprint_v1", spec_version: "2.0", display_name: "Incorrect", blueprint_id: "bad" })).toThrow(/spec_version/u);
    expect(() => parseCharacterCardV3("---\nname: Missing delimiter")).toThrow("Unclosed character card Markdown frontmatter");
    expect(() => parseCharacterCardV3("---\n- not an object\n---")).toThrow(TypeError);
    expect(() => parseCharacterCardV3(new Uint8Array([0xff, 0xfe]))).toThrow(TypeError);
  });
});
