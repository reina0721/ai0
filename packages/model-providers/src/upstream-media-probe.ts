import type { ProviderAdapterType, ProviderCapabilityKind } from "./metadata/types.js";
import { endpointFor, transcriptionForm } from "./multimodal-adapters.js";

type Medium = Extract<ProviderCapabilityKind, "tts" | "stt" | "image" | "moderation">;

const mediaEndpoints: Record<Medium, string> = {
  tts: "/audio/speech",
  stt: "/audio/transcriptions",
  image: "/images/generations",
  moderation: "/moderations"
};

function silentSpeechSample(): Uint8Array {
  const sampleRate = 16_000;
  const audioBytes = sampleRate / 2;
  const bytes = new Uint8Array(44 + audioBytes);
  const view = new DataView(bytes.buffer);
  const ascii = new TextEncoder();
  bytes.set(ascii.encode("RIFF"), 0);
  view.setUint32(4, 36 + audioBytes, true);
  bytes.set(ascii.encode("WAVEfmt "), 8);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  bytes.set(ascii.encode("data"), 36);
  view.setUint32(40, audioBytes, true);
  return bytes;
}

export function mediaProbeProtocol(
  adapterType: ProviderAdapterType,
  base: string,
  medium: Medium,
  declaredCompatible: boolean
): boolean {
  return declaredCompatible || adapterType === "openai_compatible" || base.endsWith(mediaEndpoints[medium]);
}

export async function requestMediaProbe(
  medium: Medium,
  base: string,
  model: string,
  requestHeaders: HeadersInit,
  signal: AbortSignal,
  fetchImpl: typeof fetch
): Promise<Response> {
  const headers = new Headers(requestHeaders);
  const url = endpointFor(base, mediaEndpoints[medium]);
  let body: BodyInit;
  switch (medium) {
    case "tts":
      body = JSON.stringify({ model, input: "OK", voice: "alloy", response_format: "mp3" });
      break;
    case "stt":
      headers.delete("content-type");
      body = transcriptionForm(model, silentSpeechSample(), "audio/wav");
      break;
    case "image":
      body = JSON.stringify({ model, prompt: "A square", n: 1 });
      break;
    case "moderation":
      body = JSON.stringify({ model, input: "Hello" });
      break;
  }
  return fetchImpl(url, { method: "POST", headers, body, signal });
}

export async function hasMediaProbeOutput(medium: Medium, response: Response): Promise<boolean> {
  if (medium === "tts") {
    const contentType = response.headers.get("content-type") ?? "";
    const reader = response.body?.getReader();
    if (!reader) return false;
    try {
      if (contentType && !/^(?:audio\/|application\/octet-stream\b)/iu.test(contentType)) return false;
      const { value } = await reader.read();
      return Boolean(value?.byteLength);
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }
  const data = await response.json() as {
    text?: unknown;
    data?: Array<{ url?: unknown; b64_json?: unknown }>;
    results?: Array<{ flagged?: unknown }>;
  } | null;
  if (medium === "stt") return typeof data?.text === "string";
  if (medium === "image") {
    return Array.isArray(data?.data) && data.data.some((item) =>
      (typeof item?.url === "string" && Boolean(item.url)) ||
      (typeof item?.b64_json === "string" && Boolean(item.b64_json))
    );
  }
  return Array.isArray(data?.results) && data.results.some(item => typeof item?.flagged === "boolean");
}
