import { Buffer } from "node:buffer";
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { parseAgentBlueprint, parseCharacterCardV3, serializeCharacterCard } from "./node.js";
import { maxPngCardTextBytes } from "./png-container.js";

const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const legacy = { spec: "chara_card_v2", spec_version: "2.0", data: { name: "Legacy", description: "Legacy PNG" } };
const modern = {
  spec: "chara_card_v3", spec_version: "3.0",
  data: { name: "橙色", greeting_note: "Preserve me", first_mes: "你好" }
};

function chunk(type: string, data = Buffer.alloc(0)): Buffer {
  const result = Buffer.alloc(12 + data.length);
  result.writeUInt32BE(data.length);
  result.write(type, 4, "ascii");
  data.copy(result, 8);
  let crc = 0xffffffff;
  for (const byte of result.subarray(4, 8 + data.length)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  result.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 8 + data.length);
  return result;
}

function png(...text: Buffer[]): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1, 0);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([signature, chunk("IHDR", header), ...text, chunk("IDAT", deflateSync(Buffer.alloc(5))), chunk("IEND")]);
}

function encoded(card: object): Buffer {
  return Buffer.from(Buffer.from(JSON.stringify(card), "utf8").toString("base64"), "ascii");
}

function textCard(keyword: "chara" | "ccv3", card: object): Buffer {
  return chunk("tEXt", Buffer.concat([Buffer.from(keyword + "\0"), encoded(card)]));
}

function internationalCard(keyword: "chara" | "ccv3", card: object, compressed: boolean): Buffer {
  const body = encoded(card);
  return chunk("iTXt", Buffer.concat([
    Buffer.from(keyword + "\0"), Buffer.from([Number(compressed), 0]),
    Buffer.from("zh\0角色卡\0"), compressed ? deflateSync(body) : body
  ]));
}

describe("Node character card codec", () => {
  it("allows all text forms and retains byte view offsets", () => {
    const card = parseCharacterCardV3(modern);
    const markdown = serializeCharacterCard(card, { format: "markdown" });
    const bytes = Buffer.from("sentinel" + markdown + "sentinel", "utf8").subarray(8, -8);
    expect(parseCharacterCardV3(bytes)).toEqual(card);
    expect(parseAgentBlueprint(bytes).display_name).toBe(modern.data.name);
  });

  it("reads legacy tEXt and prefers a CCv3 entry in either chunk order", () => {
    const old = textCard("chara", legacy);
    const preferred = textCard("ccv3", modern);
    expect(parseCharacterCardV3(png(old))).toMatchObject({
      spec: "chara_card_v3", data: { name: "Legacy", description: "Legacy PNG" }
    });
    for (const image of [png(old, preferred), png(preferred, old)]) {
      const offset = Buffer.concat([Buffer.from("padding"), image, Buffer.from("trailer")]).subarray(7, -7);
      expect(parseCharacterCardV3(offset)).toMatchObject(modern);
      expect(parseAgentBlueprint(offset)).toMatchObject({ display_name: "橙色", opening_utterance: "你好" });
    }
  });

  it.each([false, true])("reads iTXt with compression flag %s and both metadata keywords", compressed => {
    expect(parseCharacterCardV3(png(internationalCard("chara", legacy, compressed))).data.name).toBe("Legacy");
    expect(parseCharacterCardV3(png(internationalCard("ccv3", modern, compressed)))).toMatchObject(modern);
  });

  it("rejects missing cards, invalid text chunks, truncation and invalid preferred card versions", () => {
    expect(() => parseCharacterCardV3(png())).toThrow("PNG contains no CCv3 or chara character card");
    expect(() => parseCharacterCardV3(png(chunk("iTXt", Buffer.from("ccv3\0\x02\0\0\0text"))))).toThrow("Invalid PNG iTXt character card");
    expect(() => parseCharacterCardV3(png(chunk("tEXt", Buffer.from("ccv3\0!"))))).toThrow("Invalid PNG character card base64 payload");
    const truncated = Buffer.concat([signature, textCard("ccv3", modern).subarray(0, -1)]);
    expect(() => parseCharacterCardV3(truncated)).toThrow("Truncated PNG chunk");
    expect(() => parseAgentBlueprint(png(textCard("chara", legacy), textCard("ccv3", { ...modern, spec_version: "3.2" })))).toThrow(/spec_version/u);
  });

  it("bounds inflated iTXt data", () => {
    const compressed = deflateSync(Buffer.alloc(maxPngCardTextBytes + 1, 65));
    const oversized = chunk("iTXt", Buffer.concat([
      Buffer.from("ccv3\0"), Buffer.from([1, 0, 0, 0]), compressed
    ]));
    expect(() => parseCharacterCardV3(png(oversized))).toThrow(/larger than|too large/u);
  });
});
