/** A capped byte slice can end mid-sequence. Streaming decode leaves that suffix out. */
export function decodeUtf8(bytes: Uint8Array, partial = false): string {
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes, { stream: partial });
}

export function limitUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.byteLength <= maxBytes) return { text, truncated: false };
  return { text: decodeUtf8(bytes.subarray(0, maxBytes), true), truncated: true };
}
