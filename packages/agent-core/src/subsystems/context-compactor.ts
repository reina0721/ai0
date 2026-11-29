import { createHash } from "node:crypto";
import { sortFacetsByPriority, type ExtensionHostView } from "@ai0/extension-core";
import type {
  AgentContextCompactionResult,
  AgentRound,
  AgentToolResult,
  AudienceScope
} from "@ai0/protocol";
import { agentContextCompactorFacet } from "./facets.js";

export interface ArtifactOffloadEntry {
  readonly artifactId: string;
  readonly callId: string;
  readonly toolName: string;
  readonly byteLength: number;
  readonly fullContent: string;
  readonly previewText: string;
}

export interface ArtifactOffloadStorePort {
  saveArtifact(entry: ArtifactOffloadEntry): void;
  getArtifact(artifactId: string): ArtifactOffloadEntry | undefined;
  listArtifacts(): readonly ArtifactOffloadEntry[];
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

  listArtifacts(): readonly ArtifactOffloadEntry[] {
    return [...this.items.values()].map((item) => structuredClone(item));
  }
}

export interface ToolOutputOffloadOptions {
  readonly maxInlineChars?: number;
  readonly headPreviewChars?: number;
  readonly tailPreviewChars?: number;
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
  options: ToolOutputOffloadOptions = {}
): { projected: AgentToolResult; offloaded?: ArtifactOffloadEntry } {
  if (projected.status === "failed") return { projected };
  const maxInlineChars = options.maxInlineChars ?? 16_384;
  const serialized = typeof projected.value === "string" ? projected.value : JSON.stringify(projected.value);
  if (serialized.length <= maxInlineChars) {
    return { projected };
  }

  const headChars = options.headPreviewChars ?? 2_048;
  const tailChars = options.tailPreviewChars ?? 1_024;
  const head = serialized.slice(0, headChars);
  const tail = serialized.slice(Math.max(headChars, serialized.length - tailChars));
  const omitted = Math.max(0, serialized.length - head.length - tail.length);
  const hash = createHash("sha256").update(serialized).digest("hex").slice(0, 12);
  const artifactId = `art_${callId}_${hash}`;
  const previewText = `${head}\n... [${omitted} chars offloaded to ${artifactId}] ...\n${tail}`;
  const byteLength = Buffer.byteLength(serialized, "utf8");

  const entry: ArtifactOffloadEntry = {
    artifactId,
    callId,
    toolName,
    byteLength,
    fullContent: serialized,
    previewText
  };
  store.saveArtifact(entry);

  return {
    projected: {
      status: projected.status,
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

/**
 * Deterministic built-in fallback compactor when no external `agent.context_compactor@1` plugin is mounted:
 * Compresses older settled tool rounds into a structured audit checkpoint summary while preserving recent rounds intact.
 */
export function deterministicCompactRounds(
  rounds: readonly AgentRound[],
  targetMaxChars: number,
  keepRecentRounds = 2
): AgentContextCompactionResult {
  if (rounds.length <= keepRecentRounds || measureRoundsChars(rounds) <= targetMaxChars) {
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
          ? `failed(${rec.result.error.slice(0, 80)})`
          : `${rec.result.status}(${JSON.stringify(rec.result.value).slice(0, 120)})`;
      return `${rec.call.name}->${outcome}`;
    });
    const textNote = r.text ? ` text="${r.text.slice(0, 120)}"` : "";
    bulletLines.push(`- Round ${i}:${textNote} tools=[${toolNotes.join("; ")}]`);
  }

  const summaryText = bulletLines.join("\n").slice(0, Math.max(512, Math.floor(targetMaxChars * 0.4)));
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
}): Promise<AgentContextCompactionResult> {
  const keepRecentRounds = options.keepRecentRounds ?? 2;
  if (
    !Number.isFinite(options.maxHistoryChars) ||
    options.rounds.length <= keepRecentRounds ||
    measureRoundsChars(options.rounds) <= options.maxHistoryChars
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
          signal: options.signal
        })
      );
      if (custom && custom.compactedRoundCount > 0) {
        return custom;
      }
    }
  }

  return deterministicCompactRounds(options.rounds, options.maxHistoryChars, keepRecentRounds);
}
