import { decodeEmbeddingResponse, postRetrievalRequest } from "./retrieval-model-client.js";
import { UpstreamInferenceError } from "./upstream-model-contracts.js";

export interface EmbeddingAdapter {
  readonly modelId: string;
  embed(request: {
    texts: readonly string[];
    dimensions?: number;
    signal: AbortSignal;
  }): Promise<{ vectors: number[][]; modelId: string; dimensions: number }>;
}

export interface TranscriptionAdapter {
  readonly modelId: string;
  transcribe(request: {
    audio: Uint8Array | string;
    mimeType: string;
    language?: string;
    prompt?: string;
    signal: AbortSignal;
  }): Promise<{
    modelId: string;
    text: string;
    language?: string;
    durationMs?: number;
    segments?: readonly { startMs: number; endMs: number; text: string }[];
  }>;
}

export interface SpeechAdapter {
  readonly modelId: string;
  synthesize(request: {
    text: string;
    voiceId?: string;
    format?: "mp3" | "wav" | "pcm" | "opus";
    speed?: number;
    signal: AbortSignal;
  }): AsyncIterable<{ chunk: Uint8Array; mimeType: string }>;
}

export interface ImageGenerationAdapter {
  readonly modelId: string;
  generateImage(request: {
    prompt: string;
    size?: string;
    n?: number;
    responseFormat?: "b64_json" | "url";
    signal: AbortSignal;
  }): Promise<{
    modelId: string;
    images: readonly { mimeType: string; dataOrUri: string; revisedPrompt?: string }[];
  }>;
}

interface MultimodalConnection {
  readonly baseUrl: string;
  readonly keyAttempts: readonly (string | undefined)[];
  readonly customHeaders?: Readonly<Record<string, string>>;
}

export type ResolveMultimodalConnection = (modelId: string) => MultimodalConnection;

export function endpointFor(baseUrl: string, path: string): string {
  const base = baseUrl.replace(/\/+$/u, "");
  return base.endsWith(path) ? base : base + path;
}

export function transcriptionForm(
  modelId: string, bytes: Uint8Array, mimeType: string, language?: string, prompt?: string
): FormData {
  const form = new FormData();
  form.append("file", new Blob([bytes as BlobPart], { type: mimeType }), "audio.wav");
  form.append("model", modelId);
  form.append("response_format", "verbose_json");
  if (language) form.append("language", language);
  if (prompt) form.append("prompt", prompt);
  return form;
}

function requestHeaders(connection: MultimodalConnection, key: string | undefined, json = true): HeadersInit {
  return {
    ...(json ? { "content-type": "application/json" } : {}),
    ...(key ? { authorization: `Bearer ${key}` } : {}),
    ...connection.customHeaders
  };
}

function httpError(label: string, response: Response): Error {
  return Object.assign(new Error(`${label} HTTP ${response.status}`), { status: response.status });
}

async function tryKeys<T>(
  connection: MultimodalConnection,
  signal: AbortSignal,
  request: (key: string | undefined) => Promise<T>
): Promise<T> {
  let lastError: unknown;
  for (const key of connection.keyAttempts) {
    try {
      const result = await request(key);
      signal.throwIfAborted();
      return result;
    } catch (error) {
      signal.throwIfAborted();
      lastError = error;
    }
  }
  throw new UpstreamInferenceError(lastError);
}

export function createEmbeddingAdapter(
  modelId: string, resolve: ResolveMultimodalConnection, fetchImpl: typeof fetch
): EmbeddingAdapter {
  return {
    modelId,
    async embed({ texts, dimensions, signal }) {
      signal.throwIfAborted();
      const connection = resolve(modelId);
      const endpoint = endpointFor(connection.baseUrl, "/embeddings");
      return tryKeys(connection, signal, async key => {
        const response = await postRetrievalRequest(
          endpoint,
          { model: modelId, input: texts, dimensions },
          requestHeaders(connection, key),
          signal,
          fetchImpl
        );
        if (!response.ok) throw httpError("Embedding", response);
        const json = decodeEmbeddingResponse(await response.json());
        const vectors = json.data?.map(row => row.embedding) ?? [];
        return { vectors, modelId: json.model ?? modelId, dimensions: vectors[0]?.length ?? dimensions ?? 0 };
      });
    }
  };
}

export function createTranscriptionAdapter(
  modelId: string, resolve: ResolveMultimodalConnection, fetchImpl: typeof fetch
): TranscriptionAdapter {
  return {
    modelId,
    async transcribe({ audio, mimeType, language, prompt, signal }) {
      signal.throwIfAborted();
      const connection = resolve(modelId);
      const endpoint = endpointFor(connection.baseUrl, "/audio/transcriptions");
      const bytes = typeof audio === "string"
        ? Uint8Array.from(atob(audio.replace(/-/gu, "+").replace(/_/gu, "/")), (byte) => byte.charCodeAt(0))
        : audio;
      return tryKeys(connection, signal, async key => {
        const response = await fetchImpl(endpoint, {
          method: "POST",
          headers: requestHeaders(connection, key, false),
          body: transcriptionForm(modelId, bytes, mimeType, language, prompt),
          signal
        });
        if (!response.ok) throw httpError("Transcription", response);
        const json = await response.json() as {
          text?: string;
          language?: string;
          duration?: number;
          segments?: Array<{ start: number; end: number; text: string }>;
        };
        return {
          text: json.text ?? "",
          ...(json.language ? { language: json.language } : {}),
          ...(typeof json.duration === "number" ? { durationMs: Math.round(json.duration * 1000) } : {}),
          ...(Array.isArray(json.segments) ? {
            segments: json.segments.map(({ start, end, text }) => ({
              startMs: Math.round(start * 1000),
              endMs: Math.round(end * 1000),
              text
            }))
          } : {}),
          modelId
        };
      });
    }
  };
}

const mimeTypes = { wav: "audio/wav", pcm: "audio/pcm", opus: "audio/opus", mp3: "audio/mpeg" } as const;

export function createSpeechAdapter(
  modelId: string, resolve: ResolveMultimodalConnection, fetchImpl: typeof fetch
): SpeechAdapter {
  return {
    modelId,
    async *synthesize({ text, voiceId, format = "mp3", speed, signal }) {
      signal.throwIfAborted();
      const connection = resolve(modelId);
      const endpoint = endpointFor(connection.baseUrl, "/audio/speech");
      const mimeType = mimeTypes[format] ?? "audio/mpeg";
      let lastError: unknown;
      for (const key of connection.keyAttempts) {
        try {
          const response = await fetchImpl(endpoint, {
            method: "POST",
            headers: requestHeaders(connection, key),
            body: JSON.stringify({ model: modelId, input: text, voice: voiceId ?? "alloy", response_format: format, speed }),
            signal
          });
          signal.throwIfAborted();
          if (!response.ok || !response.body) throw httpError("Speech synthesis", response);
          const reader = response.body.getReader();
          try {
            for (;;) {
              const { done, value } = await reader.read();
              signal.throwIfAborted();
              if (done) break;
              if (value?.byteLength) yield { chunk: value, mimeType };
            }
          } finally {
            reader.releaseLock();
          }
          return;
        } catch (error) {
          signal.throwIfAborted();
          lastError = error;
        }
      }
      throw new UpstreamInferenceError(lastError);
    }
  };
}

export function createImageGenerationAdapter(
  modelId: string, resolve: ResolveMultimodalConnection, fetchImpl: typeof fetch
): ImageGenerationAdapter {
  return {
    modelId,
    async generateImage({ prompt, size = "1024x1024", n = 1, responseFormat = "b64_json", signal }) {
      signal.throwIfAborted();
      const connection = resolve(modelId);
      const endpoint = endpointFor(connection.baseUrl, "/images/generations");
      return tryKeys(connection, signal, async key => {
        const response = await fetchImpl(endpoint, {
          method: "POST",
          headers: requestHeaders(connection, key),
          body: JSON.stringify({ model: modelId, prompt, n, size, response_format: responseFormat }),
          signal
        });
        if (!response.ok) throw httpError("Image generation", response);
        const json = await response.json() as {
          data?: Array<{ b64_json?: string; url?: string; revised_prompt?: string }>;
        };
        const images = (json.data ?? []).map(item => ({
          mimeType: "image/png",
          dataOrUri: item.b64_json ?? item.url ?? "",
          ...(item.revised_prompt ? { revisedPrompt: item.revised_prompt } : {})
        }));
        return { images, modelId };
      });
    }
  };
}
