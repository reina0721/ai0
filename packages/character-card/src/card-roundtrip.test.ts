import { crc32 } from "node:zlib";
import { expect, it } from "vitest";
import { blueprintFromCharacterCardV3, blueprintToCharacterCardV3, CharacterCardV3Schema } from "@kernelbrand/character-card";
import { parseCharacterCardV3, serializeCharacterCardPng } from "@kernelbrand/character-card/node";
import { pngChunks } from "./png-container.js";

const card = CharacterCardV3Schema.parse({
  spec: "chara_card_v3",
  spec_version: "3.0",
  vendorId: "file-1",
  data: {
    name: "星", personality: "Calm", system_prompt: "Listen first.",
    nickname: "Star", assets: [{ uri: "embedded://portrait" }],
    character_book: { entries: [{ content: "Morning", vendor: false }] },
    extensions: {
      character_book: "vendor-owned field",
      ccv3_fields: { day: 1 },
      "kernelbrand.blueprint.v1": { future: "preserve" },
      "sample.vendor": { models: ["night"] }
    }
  }
});

it("retains envelope, nested data, and vendor fields even when a name is used by the blueprint adapter", () => {
  const bp = blueprintFromCharacterCardV3(card);
  expect(blueprintToCharacterCardV3(bp)).toEqual(card);
  bp.system_instructions = "Use one updated instruction.";
  const edited = blueprintToCharacterCardV3(bp);
  expect(edited.data.system_prompt).toBe(bp.system_instructions);
  expect(edited.data.personality).toBe("");
  expect(blueprintFromCharacterCardV3(edited).system_instructions).toBe(bp.system_instructions);
  expect(edited.data.extensions).toEqual(card.data.extensions);
});

it("replaces card metadata in a real PNG while preserving all image chunks and writing a valid CRC", () => {
  const avatar = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGPQWHL4PwAFFgKPuPQ2eAAAAABJRU5ErkJggg==", "base64");
  const tagged = serializeCharacterCardPng(card, avatar);
  const changed = structuredClone(card);
  changed.data.name = "新角色";
  const output = serializeCharacterCardPng(changed, tagged);
  expect(parseCharacterCardV3(output)).toEqual(changed);
  const chunks = [...pngChunks(Buffer.from(output))];
  const tags = chunks.filter(chunk => chunk.type === "tEXt");
  expect(tags).toHaveLength(1);
  const tag = tags[0]!.bytes;
  expect(tag.readUInt32BE(tag.length - 4)).toBe(crc32(tag.subarray(4, -4)));
  expect(chunks.filter(chunk => chunk.type !== "tEXt")).toEqual([...pngChunks(avatar)]);
  expect(() => serializeCharacterCardPng(card, avatar.subarray(0, -3))).toThrow();
  const corrupted = Buffer.from(avatar);
  corrupted[corrupted.length - 1] = 0;
  expect(() => serializeCharacterCardPng(card, corrupted)).toThrow(/checksum/);
});
