import { Buffer } from "node:buffer";
import { inflateSync } from "node:zlib";
import {
  parseAgentBlueprint as parseBlueprintText,
  parseCharacterCardV3 as parseCardText,
  type BlueprintOrCardInput,
  type CharacterCardInput
} from "./codec.js";
import { maxPngCardTextBytes, pngChunks, pngSignature } from "./png-container.js";

export * from "./index.js";
export { serializeCharacterCardPng } from "./png-export.js";

interface PngTextChunk {
  readonly type: "tEXt" | "iTXt";
  readonly payload: Buffer;
}

function decodePngCard({ type, payload }: PngTextChunk): Uint8Array {
  let text = payload;
  if (type === "iTXt") {
    const languageEnd = text.indexOf(0, 2);
    const translatedEnd = languageEnd < 0 ? -1 : text.indexOf(0, languageEnd + 1);
    if (translatedEnd < 0 || text[1] !== 0 || (text[0] !== 0 && text[0] !== 1)) {
      throw new SyntaxError("Invalid PNG iTXt character card");
    }
    const compressed = text[0] === 1;
    text = text.subarray(translatedEnd + 1);
    if (compressed) text = inflateSync(text, { maxOutputLength: maxPngCardTextBytes });
  }
  if (text.byteLength > maxPngCardTextBytes) throw new RangeError("PNG character card exceeds the text size limit");
  const encoded = text.toString("latin1").replace(/\s+/gu, "");
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/u.test(encoded) || encoded.length % 4 === 1) {
    throw new SyntaxError("Invalid PNG character card base64 payload");
  }
  return Buffer.from(encoded, "base64");
}

function readPngCard(png: Buffer): Uint8Array {
  let legacy: PngTextChunk | undefined;
  for (const { type, data } of pngChunks(png)) {
    if (type !== "tEXt" && type !== "iTXt") continue;
    const keywordEnd = data.indexOf(0);
    if (keywordEnd < 0) continue;
    const keyword = data.toString("latin1", 0, keywordEnd);
    if (keyword !== "ccv3" && keyword !== "chara") continue;
    const chunk: PngTextChunk = { type, payload: data.subarray(keywordEnd + 1) };
    if (keyword === "ccv3") return decodePngCard(chunk);
    legacy = chunk;
  }
  if (legacy) return decodePngCard(legacy);
  throw new SyntaxError("PNG contains no CCv3 or chara character card");
}

function unwrapPng(input: BlueprintOrCardInput): BlueprintOrCardInput {
  if (!(input instanceof Uint8Array)) return input;
  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  return bytes.subarray(0, pngSignature.length).equals(pngSignature) ? readPngCard(bytes) : input;
}

export function parseCharacterCardV3(input: CharacterCardInput): ReturnType<typeof parseCardText> {
  return parseCardText(unwrapPng(input));
}

export function parseAgentBlueprint(input: BlueprintOrCardInput): ReturnType<typeof parseBlueprintText> {
  return parseBlueprintText(unwrapPng(input));
}
