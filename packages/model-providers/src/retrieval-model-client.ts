import { requestTimeout } from "./upstream-provider-connection.js";

export interface RetrievalModelConnection {
  readonly baseUrl: string;
  readonly modelId: string;
  readonly apiKeys: readonly string[];
  readonly customHeaders?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
}

interface EmbeddingRequest {
  model: string;
  input: readonly string[] | string;
  dimensions?: number;
}

interface RerankRequest {
  model: string;
  query: string;
  documents: readonly string[];
}

export function postRetrievalRequest(
  endpoint: string,
  payload: EmbeddingRequest | RerankRequest,
  headers: HeadersInit,
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch
): Promise<Response> {
  return fetchImpl(endpoint, { method: "POST", headers, body: JSON.stringify(payload), signal });
}

interface EmbeddingRow {
  readonly index?: unknown;
  readonly embedding: number[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const invalidEmbedding = () => new Error("向量格式或维度无效");

export function decodeEmbeddingResponse(value: unknown): { model?: string; data?: EmbeddingRow[] } {
  if (!isRecord(value)) throw invalidEmbedding();
  if (value.data != null && !Array.isArray(value.data)) throw invalidEmbedding();
  const data = value.data?.map((row): EmbeddingRow => {
    if (!isRecord(row) || !Array.isArray(row.embedding)) throw invalidEmbedding();
    return { index: row.index, embedding: row.embedding };
  });
  return { model: typeof value.model === "string" ? value.model : undefined, data };
}

async function sendRetrievalRequest(
  connection: RetrievalModelConnection,
  signal: AbortSignal | undefined,
  send: (headers: HeadersInit, signal: AbortSignal) => Promise<Response>
): Promise<unknown> {
  const requestSignal = requestTimeout(Math.min(15_000, connection.timeoutMs ?? 8_000), signal);
  requestSignal.throwIfAborted();

  const keys = connection.apiKeys.length ? [...new Set(connection.apiKeys)] : [""];
  for (const [index, apiKey] of keys.entries()) {
    const response = await send(
      {
        ...connection.customHeaders,
        "content-type": "application/json",
        ...(apiKey ? { Authorization: "Bearer " + apiKey } : {})
      },
      requestSignal
    );
    requestSignal.throwIfAborted();
    if (response.ok) {
      const json = await response.json();
      requestSignal.throwIfAborted();
      return json;
    }
    if (apiKey && index + 1 < keys.length && [401, 403, 429].includes(response.status)) {
      await response.body?.cancel();
      continue;
    }
    throw new Error("服务返回 HTTP " + response.status);
  }
  throw new Error("模型服务不可用");
}

export async function fetchEmbeddings(
  connection: RetrievalModelConnection,
  input: readonly string[],
  signal?: AbortSignal
): Promise<number[][]> {
  const endpoint = connection.baseUrl.replace(/\/+$/u, "") + "/embeddings";
  const response = await sendRetrievalRequest(connection, signal, (headers, requestSignal) =>
    postRetrievalRequest(endpoint, { model: connection.modelId, input }, headers, requestSignal, connection.fetch)
  );
  const { data } = decodeEmbeddingResponse(response);
  if (data?.length !== input.length) throw invalidEmbedding();
  const vectors: number[][] = [];
  let dimensions: number | undefined;
  for (const { index, embedding } of data) {
    dimensions ??= embedding.length;
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= input.length ||
        vectors[index] || !dimensions || embedding.length !== dimensions || !embedding.every(Number.isFinite)) {
      throw invalidEmbedding();
    }
    vectors[index] = embedding;
  }
  return vectors;
}

export async function rerankDocuments(
  connection: RetrievalModelConnection,
  query: string,
  documents: readonly string[],
  signal?: AbortSignal
): Promise<Array<{ index: number; score: number }>> {
  const endpoint = connection.baseUrl.replace(/\/+$/u, "") + "/rerank";
  const response = await sendRetrievalRequest(connection, signal, (headers, requestSignal) =>
    postRetrievalRequest(endpoint, { model: connection.modelId, query, documents }, headers, requestSignal, connection.fetch)
  );
  if (!isRecord(response) || !Array.isArray(response.results) || !response.results.length) {
    throw new Error("精排响应无效");
  }
  const seen = new Set<number>();
  return response.results.map((row) => {
    if (!isRecord(row) || typeof row.index !== "number" || !Number.isInteger(row.index) ||
        row.index < 0 || row.index >= documents.length || seen.has(row.index) ||
        typeof row.relevance_score !== "number" || !Number.isFinite(row.relevance_score)) {
      throw new Error("精排响应无效");
    }
    seen.add(row.index);
    return { index: row.index, score: row.relevance_score };
  });
}
