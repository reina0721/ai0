import { randomUUID } from "node:crypto";
import { sortFacetsByPriority, type ExtensionHostView } from "@kernelbrand/extension-core";
import type {
  AgentContextCompactionResult,
  AgentRound,
  AgentToolDefinition,
  AgentToolResult,
  AgentToolScope,
  ArtifactOffloadEntry,
  AudienceScope
} from "@kernelbrand/protocol";
import { sameAgentToolScope } from "@kernelbrand/protocol";
import { agentContextCompactorFacet } from "./facets.js";

export type { ArtifactOffloadEntry } from "@kernelbrand/protocol";

export interface ArtifactOffloadStorePort {
  saveArtifact(entry: ArtifactOffloadEntry): void | boolean;
  getArtifact(artifactId: string): ArtifactOffloadEntry | undefined;
  hasArtifact(artifactId: string, scope?: AgentToolScope): boolean;
  listArtifacts(): readonly ArtifactOffloadEntry[];
  hasArtifactsForScope(scope: AgentToolScope): boolean;
}

export class InMemoryArtifactOffloadStore implements ArtifactOffloadStorePort {
  private readonly items = new Map<string, ArtifactOffloadEntry>();

  saveArtifact(entry: ArtifactOffloadEntry): void {
    this.items.set(entry.artifactId, structuredClone(entry));
  }

  getArtifact(artifactId: string): ArtifactOffloadEntry | undefined {
    const found = this.items.get(artifactId);
    return found ? structuredClone(found) : undefined;
  }

  hasArtifact(artifactId: string, scope?: AgentToolScope): boolean {
    const found = this.items.get(artifactId);
    return found !== undefined && (scope ? Boolean(found.scope && sameAgentToolScope(found.scope, scope)) : !found.scope);
  }

  listArtifacts(): readonly ArtifactOffloadEntry[] {
    return [...this.items.values()].map((item) => structuredClone(item));
  }

  hasArtifactsForScope(scope: AgentToolScope): boolean {
    return [...this.items.values()].some(entry => entry.scope && sameAgentToolScope(entry.scope, scope));
  }
}

export interface ToolOutputOffloadOptions {
  readonly maxInlineChars?: number;
  readonly headPreviewChars?: number;
  readonly tailPreviewChars?: number;
}

export const ARTIFACT_READER = "agent.read_tool_result";

export function createArtifactReader(store: ArtifactOffloadStorePort): AgentToolDefinition {
  return {
    name: ARTIFACT_READER,
    description: "Read the next page of a tool result from this session, starting with an artifact ID and then the returned cursor.",
    capabilityRisk: "read_only_safe",
    inputSchema: {
      jsonSchema: {
        type: "object",
        required: ["artifactId"],
        properties: { artifactId: { type: "string" }, cursor: { type: "string" } },
        additionalProperties: false
      },
      parse(input) {
        if (!input || typeof input !== "object" || !("artifactId" in input) || typeof input.artifactId !== "string" ||
          !/^art_[a-f0-9-]{36}$/u.test(input.artifactId)) throw new TypeError("Invalid artifact ID");
        const cursor = "cursor" in input ? input.cursor : undefined;
        if (cursor !== undefined && (typeof cursor !== "string" || cursor.length > 128)) throw new TypeError("Invalid artifact cursor");
        return { artifactId: input.artifactId, cursor };
      }
    },
    resultSchema: { jsonSchema: { type: "object" }, parse: value => value },
    execute(call, signal, context) {
      signal.throwIfAborted();
      const { artifactId, cursor } = call.input as { artifactId: string; cursor?: string };
      const entry = context?.scope ? store.getArtifact(artifactId) : undefined;
      if (!entry?.scope || !context?.scope || !sameAgentToolScope(entry.scope, context.scope)) {
        return { status: "failed", error: "TOOL_RESULT_NOT_AVAILABLE" };
      }
      const bytes = Buffer.from(entry.fullContent, "utf8");
      const boundary = (offset: number) => offset === bytes.length || (bytes[offset]! & 0xc0) !== 0x80;
      const encode = (offset: number) => Buffer.from(`${artifactId}:${offset}`).toString("base64url");
      const decoded = cursor === undefined ? undefined : Buffer.from(cursor, "base64url").toString("utf8");
      const start = decoded === undefined ? 0 : Number(decoded.slice(artifactId.length + 1));
      if (!Number.isSafeInteger(start) || start < 0 || start >= bytes.length || !boundary(start) ||
        (cursor !== undefined && encode(start) !== cursor)) {
        return { status: "failed", error: "INVALID_TOOL_RESULT_CURSOR" };
      }
      let end = Math.min(start + 2048, bytes.length);
      while (!boundary(end)) end--;
      return {
        status: "verified",
        value: { content: bytes.toString("utf8", start, end), nextCursor: end < bytes.length ? encode(end) : null },
        artifactRefId: entry.artifactId,
        resultTaint: entry.taint,
        ...(entry.provenanceRefs ? { provenanceRefs: structuredClone({
          memoryIds: [...entry.provenanceRefs.memoryIds], eventIds: [...entry.provenanceRefs.eventIds]
        }) } : {})
      };
    },
    project: value => value
  };
}

/**
 * Offloads oversized tool outputs (e.g., 100KB file reads or build logs) into an ArtifactStore
 * and replaces the model-projected payload with a compact head+tail preview and artifact reference,
 * preventing single tool calls from blowing up the LLM context window.
 */
export function offloadOversizedToolProjection(
  callId: string,
  toolName: string,
  projected: AgentToolResult,
  store: ArtifactOffloadStorePort,
  options: ToolOutputOffloadOptions = {},
  metadata: Pick<ArtifactOffloadEntry, "runId" | "scope" | "taint" | "provenanceRefs"> = {}
): { projected: AgentToolResult; offloaded?: ArtifactOffloadEntry } {
  if (projected.status === "failed") return { projected };
  const maxInlineChars = options.maxInlineChars ?? 16_384;
  const serialized = typeof projected.value === "string" ? projected.value : JSON.stringify(projected.value);
  if (serialized === undefined || serialized.length <= maxInlineChars) {
    return { projected };
  }

  const headChars = options.headPreviewChars ?? 2_048;
  const tailChars = options.tailPreviewChars ?? 1_024;
  const points = Array.from(serialized);
  const headEnd = Math.min(headChars, points.length);
  const tailStart = Math.max(headEnd, points.length - tailChars);
  const head = points.slice(0, headEnd).join("");
  const tail = points.slice(tailStart).join("");
  const omitted = tailStart - headEnd;
  const artifactId = `art_${randomUUID()}`;
  const previewText = `${head}\n... [${omitted} chars offloaded to ${artifactId}] ...\n${tail}`;
  const byteLength = Buffer.byteLength(serialized, "utf8");

  const entry: ArtifactOffloadEntry = {
    artifactId,
    callId,
    toolName,
    byteLength,
    fullContent: serialized,
    previewText,
    ...metadata
  };
  if (store.saveArtifact(entry) === false) {
    return { projected: { status: "unverified", value: { execution: "returned", projection: "revoked" } } };
  }

  return {
    projected: {
      ...projected,
      artifactRefId: artifactId,
      value: {
        type: "artifact_ref",
        artifactId,
        byteLength,
        previewText
      }
    },
    offloaded: entry
  };
}

export function measureRoundsChars(rounds: readonly AgentRound[]): number {
  let total = 0;
  for (const round of rounds) {
    total += round.text.length;
    for (const rec of round.receipts) {
      total += rec.call.name.length + JSON.stringify(rec.call.input ?? null).length;
      total += JSON.stringify(rec.result).length;
    }
  }
  return total;
}

/** Trim model-facing text at complete Unicode code points while preserving receipt pairing. */
export function pruneToolResults(rounds: readonly AgentRound[], maxCodePoints: number) {
  let count = 0;
  let removedCodePoints = 0;
  const trimmed = rounds.map(round => ({
    ...round,
    receipts: round.receipts.map(receipt => {
      const { result } = receipt;
      const value = result.status === "failed" ? result.error : result.value;
      const serialized = typeof value === "string" ? value : JSON.stringify(value);
      if (!serialized || serialized.length <= maxCodePoints) return receipt;
      const points = Array.from(serialized);
      if (points.length <= maxCodePoints) return receipt;
      const head = Math.floor(maxCodePoints / 2);
      const tail = maxCodePoints - head;
      const removed = points.length - maxCodePoints;
      const preview = points.slice(0, head).join("") +
        `\n[... ${removed} code points pruned ...]\n` + points.slice(points.length - tail).join("");
      if (preview.length >= serialized.length) return receipt;
      count++;
      removedCodePoints += removed;
      return {
        ...receipt,
        result: result.status === "failed" ? { ...result, error: preview } : { ...result, value: preview }
      };
    })
  }));
  return { rounds: trimmed, count, removedCodePoints };
}

/**
 * Deterministic built-in fallback compactor when no external `agent.context_compactor@1` plugin is mounted:
 * Compresses older settled tool rounds into a structured audit checkpoint summary while preserving recent rounds intact.
 */
export function deterministicCompactRounds(
  rounds: readonly AgentRound[],
  targetMaxChars: number,
  keepRecentRounds = 2,
  force = false
): AgentContextCompactionResult {
  if (rounds.length <= keepRecentRounds || (!force && measureRoundsChars(rounds) <= targetMaxChars)) {
    return { summaryText: "", retainedRounds: structuredClone([...rounds]), compactedRoundCount: 0 };
  }

  const cutoff = Math.max(1, rounds.length - Math.max(1, keepRecentRounds));
  const evicted = rounds.slice(0, cutoff);
  const retained = structuredClone(rounds.slice(cutoff));

  const bulletLines: string[] = [`[Compacted ${evicted.length} earlier execution round(s)]`];
  for (let i = 0; i < evicted.length; i++) {
    const r = evicted[i]!;
    const toolNotes = r.receipts.map((rec) => {
      const outcome =
        rec.result.status === "failed"
          ? `failed(${Array.from(rec.result.error).slice(0, 80).join("")})`
          : `${rec.result.status}(${Array.from(JSON.stringify(rec.result.value) ?? "").slice(0, 120).join("")})`;
      return `${rec.call.name}->${outcome}`;
    });
    const textNote = r.text ? ` text="${Array.from(r.text).slice(0, 120).join("")}"` : "";
    bulletLines.push(`- Round ${i}:${textNote} tools=[${toolNotes.join("; ")}]`);
  }

  const summaryText = Array.from(bulletLines.join("\n")).slice(0, Math.max(64, Math.floor(targetMaxChars * 0.4))).join("");
  return {
    summaryText,
    retainedRounds: retained,
    compactedRoundCount: evicted.length
  };
}

export async function runContextCompactionIfNeeded(options: {
  readonly rounds: readonly AgentRound[];
  readonly maxHistoryChars: number;
  readonly keepRecentRounds?: number;
  readonly host?: ExtensionHostView;
  readonly audience?: AudienceScope;
  readonly signal: AbortSignal;
  readonly trigger?: "pressure" | "context_overflow";
  readonly force?: boolean;
}): Promise<AgentContextCompactionResult> {
  const keepRecentRounds = options.keepRecentRounds ?? 2;
  if (
    !Number.isFinite(options.maxHistoryChars) ||
    options.rounds.length <= keepRecentRounds ||
    (!options.force && measureRoundsChars(options.rounds) <= options.maxHistoryChars)
  ) {
    return {
      summaryText: "",
      retainedRounds: structuredClone([...options.rounds]),
      compactedRoundCount: 0
    };
  }

  const audience = options.audience ?? "only_owner";
  if (options.host) {
    const compactors = sortFacetsByPriority(options.host.listFacets(agentContextCompactorFacet)).filter((entry) =>
      options.host!.allowsAudienceScope(entry.packageId, audience, entry.facetId)
    );
    for (const entry of compactors) {
      const custom = await options.host.invokeFacetAsync(entry, (compactor) =>
        compactor.compact({
          rounds: structuredClone(options.rounds),
          targetMaxChars: options.maxHistoryChars,
          keepRecentRounds,
          trigger: options.trigger ?? "pressure",
          signal: options.signal
        })
      );
      if (custom && custom.compactedRoundCount > 0) {
        // Accept a summary and a suffix size. The original whole rounds own the tool pairing.
        if (Number.isSafeInteger(custom.compactedRoundCount) && custom.compactedRoundCount <= options.rounds.length - keepRecentRounds &&
          custom.retainedRounds.length === options.rounds.length - custom.compactedRoundCount &&
          custom.summaryText) {
          return { ...custom, retainedRounds: options.rounds.slice(custom.compactedRoundCount) };
        }
      }
    }
  }

  return deterministicCompactRounds(options.rounds, options.maxHistoryChars, keepRecentRounds, options.force);
}
