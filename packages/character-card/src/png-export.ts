import { crc32 } from "node:zlib";
import type { CharacterCardV3 } from "@kernelbrand/protocol/character-card";
import { serializeCharacterCard } from "./codec.js";
import { maxPngCardTextBytes, pngChunks, pngSignature } from "./png-container.js";

function encodeCardChunk(card: CharacterCardV3) {
  const json = Buffer.from(serializeCharacterCard(card), "utf8");
  if (4 * Math.ceil(json.length / 3) > maxPngCardTextBytes) {
    throw new RangeError("PNG character card exceeds the text size limit");
  }
  const data = Buffer.from("ccv3\0" + json.toString("base64"), "ascii");
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length);
  chunk.write("tEXt", 4, "ascii");
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

/** Embed a card in an existing avatar image. Other metadata and image chunks stay byte-identical. */
export function serializeCharacterCardPng(card: CharacterCardV3, image: Uint8Array): Uint8Array {
  const original = Buffer.from(image.buffer, image.byteOffset, image.byteLength);
  const output: Uint8Array[] = [pngSignature];
  let hasHeader = false;
  let hasPixels = false;
  for (const { type, data, bytes } of pngChunks(original)) {
    if (crc32(bytes.subarray(4, -4)) !== bytes.readUInt32BE(bytes.length - 4)) {
      throw new SyntaxError(`Invalid PNG ${type} checksum`);
    }
    if (!hasHeader) {
      if (type !== "IHDR" || data.length !== 13) throw new SyntaxError("PNG requires an IHDR header");
      hasHeader = true;
    } else if (type === "IHDR") {
      throw new SyntaxError("Duplicate PNG header");
    }
    if (type === "IDAT") hasPixels = true;
    if (type === "IEND") {
      if (!hasPixels || data.length !== 0) throw new SyntaxError("Incomplete PNG image");
      output.push(encodeCardChunk(card));
    }
    if (type === "tEXt" || type === "zTXt" || type === "iTXt") {
      const separator = data.indexOf(0);
      const keyword = separator >= 0 ? data.toString("latin1", 0, separator) : "";
      if (keyword === "ccv3" || keyword === "chara") continue;
    }
    output.push(bytes);
  }
  return Buffer.concat(output);
}
