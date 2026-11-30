import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type { EpistemicType, MemoryTier } from "@kernelbrand/protocol";

const DEFAULT_QUERY_LIMIT = 100;

export const EMBEDDING_DIMENSIONS = 16;

export const TARGET_INSTANCE_STORAGE_KEY = "__kernelbrand_target_instance";

export function normalizeStorageMemoryTier(tier: string): MemoryTier {
  if (
    tier === "episodic_experience" ||
    tier === "semantic_fact" ||
    tier === "relational_tacit" ||
    tier === "kb_crystallized_gist" ||
    tier === "restricted_policy_guard"
  ) {
    return tier;
  }
  return "episodic_experience";
}

export function normalizeStorageEpistemicType(epistemicType: string): EpistemicType {
  if (
    epistemicType === "observed_firsthand" ||
    epistemicType === "reported_hearsay" ||
    epistemicType === "inferred_hypothesis" ||
    epistemicType === "imagined_narrative"
  ) {
    return epistemicType;
  }
  return "observed_firsthand";
}

export function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_QUERY_LIMIT;
  return Math.max(1, Math.min(1_000, Math.trunc(limit)));
}

export function buildFts5MatchExpression(queryText: string): string | undefined {
  const tokens = queryText
    .normalize("NFKC")
    .toLocaleLowerCase("en-US")
    .match(/[\p{L}\p{N}_]+/gu);
  if (tokens === null) return undefined;

  const uniqueTokens = [...new Set(tokens)];
  if (uniqueTokens.length === 0) return undefined;
  return uniqueTokens
    .map((token) => `"${token.replaceAll('"', '""')}"`)
    .join(" OR ");
}

export function plainRow<T>(row: Record<string, SQLOutputValue>): T {
  return { ...row } as T;
}

export function plainRows<T>(rows: Record<string, SQLOutputValue>[]): T[] {
  return rows.map((row) => plainRow<T>(row));
}

function parseEmbedding(value: SQLOutputValue): number[] | undefined {
  if (typeof value !== "string") return undefined;

  try {
    const parsed: unknown = JSON.parse(value);
    if (
      !Array.isArray(parsed) ||
      parsed.length === 0 ||
      parsed.some(
        (component) =>
          typeof component !== "number" || !Number.isFinite(component)
      )
    ) {
      return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
}

export function vecCosineSimilarity(
  vectorAJson: SQLOutputValue,
  vectorBJson: SQLOutputValue
): number {
  const vectorA = parseEmbedding(vectorAJson);
  const vectorB = parseEmbedding(vectorBJson);
  if (vectorA === undefined || vectorB === undefined) return 0;
  if (vectorA.length !== vectorB.length) return 0;

  let dotProduct = 0;
  let magnitudeA = 0;
  let magnitudeB = 0;
  for (let index = 0; index < vectorA.length; index += 1) {
    const componentA = vectorA[index];
    const componentB = vectorB[index];
    if (componentA === undefined || componentB === undefined) return 0;
    dotProduct += componentA * componentB;
    magnitudeA += componentA * componentA;
    magnitudeB += componentB * componentB;
  }

  if (magnitudeA === 0 || magnitudeB === 0) return 0;
  const similarity = dotProduct / Math.sqrt(magnitudeA * magnitudeB);
  return Math.max(-1, Math.min(1, similarity));
}

export function computeDeterministicEmbedding(text: string): number[] {
  const normalizedText = text.normalize("NFKC").toLocaleLowerCase("en-US");
  const paddedCharacters = Array.from(`^^${normalizedText}$$`);
  const embedding = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);

  for (let offset = 0; offset <= paddedCharacters.length - 3; offset += 1) {
    const trigram = paddedCharacters.slice(offset, offset + 3).join("");
    let hash = 2_166_136_261;
    for (const character of trigram) {
      hash ^= character.codePointAt(0) ?? 0;
      hash = Math.imul(hash, 16_777_619) >>> 0;
    }
    const dimension = hash & (EMBEDDING_DIMENSIONS - 1);
    const sign = (hash & EMBEDDING_DIMENSIONS) === 0 ? 1 : -1;
    const previous = embedding[dimension] ?? 0;
    embedding[dimension] = previous + sign;
  }

  const norm = Math.sqrt(
    embedding.reduce((sum, component) => sum + component * component, 0)
  );
  if (norm === 0) return embedding;
  return embedding.map((component) => component / norm);
}

export function embeddingJson(
  externalEmbedding: ReadonlyArray<number> | undefined,
  fallbackText: string
): string {
  const embedding =
    externalEmbedding === undefined
      ? computeDeterministicEmbedding(fallbackText)
      : Array.from(externalEmbedding);
  if (
    embedding.length === 0 ||
    embedding.some((component) => !Number.isFinite(component))
  ) {
    throw new TypeError("Embeddings must contain finite numeric components.");
  }
  return JSON.stringify(embedding);
}

export function registerVectorFunction(database: DatabaseSync): void {
  database.function(
    "vec_cosine_similarity",
    { deterministic: true },
    vecCosineSimilarity
  );
}

export function assertFiniteTimestamp(value: number, label: string): void {
  if (!Number.isFinite(value)) {
    throw new TypeError(`${label} must be a finite number.`);
  }
}
