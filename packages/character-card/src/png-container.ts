export const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
export const maxPngCardTextBytes = 16 * 1024 * 1024;

/** Walk existing chunks without decompressing the image or copying pixel data. */
export function* pngChunks(image: Buffer) {
  if (!image.subarray(0, pngSignature.length).equals(pngSignature)) {
    throw new SyntaxError("Invalid PNG signature");
  }
  for (let start = pngSignature.length; start + 12 <= image.length;) {
    const end = start + 12 + image.readUInt32BE(start);
    if (end > image.length) throw new SyntaxError("Truncated PNG chunk");
    const type = image.toString("latin1", start + 4, start + 8);
    yield { type, data: image.subarray(start + 8, end - 4), bytes: image.subarray(start, end) };
    if (type === "IEND") return;
    start = end;
  }
  throw new SyntaxError("PNG ended without IEND");
}
