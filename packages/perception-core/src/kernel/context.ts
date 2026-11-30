import type { AudienceScope } from "@kernelbrand/protocol";
import type { SensoryCoverage as Coverage } from "./sensory.js";

export interface ContextEntry {
  audienceScope: AudienceScope;
  payload: unknown;
  coverage?: Coverage;
  observedAtMs?: number;
  freshnessTtlMs?: number;
}

type CoverageLock = { coverage: "blind" | "disconnected"; reason: string };

export interface ContextBucketUpdateOutcome {
  readonly accepted: boolean;
  readonly reason?: "stale_out_of_order_watermark";
  readonly watermarkMs?: number;
}

function audiencePermits(entryAudience: AudienceScope, readerAudience: AudienceScope): boolean {
  if (readerAudience === "only_owner") return true;
  return entryAudience === readerAudience || entryAudience === "public_all";
}

/**
 * Distilled & hardened AIRI `context-registry`:
 * Writer-isolated context buckets (`replace-self` / `append-self`) with freshness TTL,
 * `blind / disconnected` locks, audience ceiling filtering, and monotonic causal watermarks
 * preventing out-of-order late sensor packets from overwriting newer state.
 */
export class ScopedContextRegistry {
  private readonly buckets = new Map<string, ContextEntry[]>();
  private readonly locks = new Map<string, CoverageLock>();
  private readonly watermarks = new Map<string, number>();
  private readonly history: { sourceKey: string; entry: ContextEntry }[] = [];

  constructor(private readonly historyLimit = 400) {
    if (!Number.isSafeInteger(historyLimit) || historyLimit < 0) {
      throw new RangeError("Invalid history limit");
    }
  }

  update(
    sourceKey: string,
    mode: "replace-self" | "append-self",
    entry: ContextEntry
  ): ContextBucketUpdateOutcome {
    const snapshot = structuredClone(entry);
    const { coverage, observedAtMs, freshnessTtlMs } = snapshot;
    if (
      coverage &&
      !["blind", "disconnected", "stale"].includes(coverage) &&
      (observedAtMs === undefined ||
        !Number.isFinite(observedAtMs) ||
        freshnessTtlMs === undefined ||
        !Number.isFinite(freshnessTtlMs) ||
        freshnessTtlMs < 0)
    ) {
      throw new Error("Coverage requires a finite freshness window");
    }

    if (observedAtMs !== undefined && Number.isFinite(observedAtMs)) {
      const priorWatermark = this.watermarks.get(sourceKey);
      if (mode === "replace-self" && priorWatermark !== undefined && observedAtMs < priorWatermark) {
        return {
          accepted: false,
          reason: "stale_out_of_order_watermark",
          watermarkMs: priorWatermark
        };
      }
      if (priorWatermark === undefined || observedAtMs > priorWatermark) {
        this.watermarks.set(sourceKey, observedAtMs);
      }
    }

    this.buckets.set(
      sourceKey,
      mode === "replace-self" ? [snapshot] : [...(this.buckets.get(sourceKey) ?? []), snapshot]
    );
    this.history.push({ sourceKey, entry: snapshot });
    if (this.history.length > this.historyLimit) this.history.shift();
    return {
      accepted: true,
      ...(this.watermarks.has(sourceKey) ? { watermarkMs: this.watermarks.get(sourceKey) } : {})
    };
  }

  lockBlindness(sourceKey: string, reason: string) {
    this.locks.set(sourceKey, { coverage: "blind", reason });
  }

  disconnect(sourceKey: string) {
    this.locks.set(sourceKey, { coverage: "disconnected", reason: "writer_disconnected" });
  }

  readmit(sourceKey: string) {
    this.buckets.delete(sourceKey);
    this.locks.delete(sourceKey);
    this.watermarks.delete(sourceKey);
  }

  removeWriter(sourceKey: string) {
    this.buckets.delete(sourceKey);
    this.watermarks.delete(sourceKey);
  }

  removeWritersByPrefix(prefix: string): number {
    let removed = 0;
    for (const key of [...this.buckets.keys()]) {
      if (key === prefix || key.startsWith(`${prefix}:`) || key.startsWith(`${prefix}/`)) {
        this.buckets.delete(key);
        this.watermarks.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  contextHistory(audience: AudienceScope) {
    return structuredClone(
      this.history.filter(
        ({ sourceKey, entry }) => !this.locks.has(sourceKey) && audiencePermits(entry.audienceScope, audience)
      )
    );
  }

  snapshotForAudience(audience: AudienceScope, nowMs: number) {
    if (!Number.isFinite(nowMs)) throw new RangeError("Invalid snapshot time");
    return structuredClone(
      [...this.buckets].flatMap(([sourceKey, entries]) =>
        entries
          .filter((entry) => audiencePermits(entry.audienceScope, audience))
          .map((entry) => {
            const lock = this.locks.get(sourceKey);
            const expired =
              entry.observedAtMs !== undefined &&
              entry.freshnessTtlMs !== undefined &&
              (nowMs < entry.observedAtMs || nowMs - entry.observedAtMs > entry.freshnessTtlMs);
            const coverage =
              lock?.coverage ??
              (expired && entry.coverage !== "blind" && entry.coverage !== "disconnected"
                ? "stale"
                : entry.coverage);
            const unavailable = coverage === "blind" || coverage === "disconnected" || coverage === "stale";
            return {
              ...entry,
              sourceKey,
              coverage,
              payload: unavailable ? undefined : entry.payload,
              reason: lock?.reason
            };
          })
      )
    );
  }
}

export { ScopedContextRegistry as ScopedContextBucketRegistry };

function normalizeAcousticText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "")
    .trim();
}

/**
 * Self-Echo Loopback Suppressor:
 * Prevents outbound TTS audio captured by open microphones from re-entering PerceptionCore as user speech.
 */
export class SelfEchoSuppressionRing {
  private readonly recentUtterances: Array<{ normalized: string; emittedAtMs: number }> = [];

  constructor(
    private readonly echoWindowMs = 5_000,
    private readonly maxEntries = 32
  ) {}

  recordOutboundUtterance(text: string, emittedAtMs: number): void {
    const normalized = normalizeAcousticText(text);
    if (normalized.length < 2) return;
    this.prune(emittedAtMs);
    this.recentUtterances.push({ normalized, emittedAtMs });
    if (this.recentUtterances.length > this.maxEntries) {
      this.recentUtterances.shift();
    }
  }

  isLikelySelfEcho(candidateTranscript: string, observedAtMs: number): boolean {
    this.prune(observedAtMs);
    const candidate = normalizeAcousticText(candidateTranscript);
    if (candidate.length < 2) return false;
    return this.recentUtterances.some(
      (item) =>
        observedAtMs >= item.emittedAtMs &&
        observedAtMs - item.emittedAtMs <= this.echoWindowMs &&
        (item.normalized === candidate ||
          (candidate.length >= 4 && item.normalized.includes(candidate)))
    );
  }

  private prune(nowMs: number): void {
    while (
      this.recentUtterances.length > 0 &&
      nowMs - this.recentUtterances[0]!.emittedAtMs > this.echoWindowMs * 2
    ) {
      this.recentUtterances.shift();
    }
  }
}

export interface ReflexSignal {
  streamId: string;
  regimeChanged?: boolean;
  critical?: boolean;
}
export interface ReflexRule<S> {
  id: string;
  matches(signal: S): boolean;
  execute(signal: S): void;
}

export class ReflexGate<S extends ReflexSignal> {
  private readonly suppressed = new Map<string, number>();

  constructor(private readonly rules: readonly ReflexRule<S>[] = []) {}

  evaluate(signal: S) {
    const count = this.suppressed.get(signal.streamId) ?? 0;
    const rule =
      signal.critical || signal.regimeChanged ? undefined : this.rules.find((entry) => entry.matches(signal));
    if (rule) {
      rule.execute(signal);
      this.suppressed.set(signal.streamId, count + 1);
      return {
        escalateToConscious: false as const,
        reason: { kind: "routine", rule: rule.id },
        suppressedRoutineCount: count + 1,
        llmTokens: 0
      };
    }
    this.suppressed.delete(signal.streamId);
    return {
      escalateToConscious: true as const,
      reason: {
        kind: signal.critical ? "critical" : signal.regimeChanged ? "regime_transition" : "novel"
      },
      suppressedRoutineCount: count
    };
  }
}
