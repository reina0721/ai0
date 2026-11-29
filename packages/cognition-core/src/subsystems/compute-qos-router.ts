import { BrainRegionRouter, type BrainRegionModelConfig, type ComputeBudgetStatus } from "../kernel/brain-region-router.js";
import type { IVirtualClock } from "../kernel/virtual-clock.js";

export type StandardComputeRegion =
  | "W1_fast_dialogue"
  | "W2_agency_planner"
  | "W3_background_consolidation"
  | "W4_multimodal"
  | "L0_policy_guard";

export interface ComputeRegionRoute extends BrainRegionModelConfig {
  readonly status: "READY" | "BUDGET_FUSE_TRIPPED";
  readonly budget: ComputeBudgetStatus;
  readonly selected_model_id?: string;
  readonly throttled_fallback: boolean;
  readonly qos_directive?: string;
}

export interface StyleConsistencyMetrics {
  readonly sentence_length_similarity: number;
  readonly punctuation_cadence_similarity: number;
  readonly pronoun_consistency: number;
  readonly zero_boilerplate_phrase_rate: number;
  readonly semantic_cosine_similarity: number;
}

export const L0_POLICY_EMERGENCY_RESERVE = 0.05;

const DEFAULT_THROTTLED_DIRECTIVE = "[Compute QoS: running on fallback tier; keep reasoning and output concise.]";
const DEFAULT_EXHAUSTED_DIRECTIVE = "[Compute QoS: non-critical compute budget exhausted; only L0 policy guard remains active.]";
const PUNCTUATION = /[,.!?;:，。！？；：、]/gu;
const PRONOUNS = /\b(?:i|we|you|they|he|she|it)\b|(?:我|我们|你|你们|他|她|它|他们|她们|它们)/giu;
const BOILERPLATE = /(?:赋能|抓手|闭环|颗粒度|战略升级|降本增效|as an ai language model)/giu;

const clamp01 = (value: number): number => (Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0);
const average = (values: number[]): number => (values.length ? values.reduce((sum, v) => sum + v, 0) / values.length : 0);
const chars = (samples: string[]): number => samples.reduce((sum, sample) => sum + [...sample].length, 0);
const similarity = (left: number, right: number): number =>
  left === 0 && right === 0 ? 1 : 1 - Math.abs(left - right) / Math.max(left, right, 1);

const frequencies = (samples: string[]): Map<string, number> => {
  const map = new Map<string, number>();
  for (const token of samples.join(" ").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    map.set(token, (map.get(token) ?? 0) + 1);
  }
  return map;
};

const cosine = (left: Map<string, number>, right: Map<string, number>): number => {
  const keys = new Set([...left.keys(), ...right.keys()]);
  let dot = 0;
  let leftSq = 0;
  let rightSq = 0;
  for (const key of keys) {
    const a = left.get(key) ?? 0;
    const b = right.get(key) ?? 0;
    dot += a * b;
    leftSq += a * a;
    rightSq += b * b;
  }
  return leftSq && rightSq ? dot / Math.sqrt(leftSq * rightSq) : leftSq === rightSq ? 1 : 0;
};

/**
 * Companion-neutral Compute Quality-of-Service Router (`ComputeQoSRouter`).
 * Selects primary vs fallback models across compute regions based on remaining token/compute budget
 * and concurrency headroom, reserving emergency headroom for `L0_policy_guard`.
 */
export class ComputeQoSRouter {
  private readonly bindings: BrainRegionRouter<StandardComputeRegion>;
  private readonly throttledDirective: string;
  private readonly exhaustedDirective: string;
  private readonly fallbackThreshold: number;
  private readonly fuseReserve: number;

  constructor(
    config: Record<StandardComputeRegion, BrainRegionModelConfig>,
    options: {
      throttledDirective?: string;
      exhaustedDirective?: string;
      fallbackThreshold?: number;
      fuseReserve?: number;
    } = {}
  ) {
    this.bindings = new BrainRegionRouter(config);
    this.throttledDirective = options.throttledDirective ?? DEFAULT_THROTTLED_DIRECTIVE;
    this.exhaustedDirective = options.exhaustedDirective ?? DEFAULT_EXHAUSTED_DIRECTIVE;
    this.fallbackThreshold = clamp01(options.fallbackThreshold ?? 0.25);
    this.fuseReserve = clamp01(options.fuseReserve ?? L0_POLICY_EMERGENCY_RESERVE);
  }

  updateRegions(config: Record<StandardComputeRegion, BrainRegionModelConfig>): void {
    this.bindings.updateRegions(config);
  }

  getRegionConfig(region: StandardComputeRegion): BrainRegionModelConfig {
    return this.bindings.getRegionConfig(region);
  }

  routeForRegion(
    region: StandardComputeRegion,
    remainingBudgetRatio = 1,
    concurrencyHeadroomRatio = 1
  ): ComputeRegionRoute {
    const budgetRatio = clamp01(remainingBudgetRatio);
    const headroomRatio = clamp01(concurrencyHeadroomRatio);
    const isEmergencyGuard = region === "L0_policy_guard";
    const budget: ComputeBudgetStatus =
      !isEmergencyGuard && budgetRatio <= this.fuseReserve
        ? "budget_exhausted"
        : !isEmergencyGuard && (budgetRatio < this.fallbackThreshold || headroomRatio < this.fallbackThreshold)
          ? "throttled_fallback"
          : "normal";
    const route = this.bindings.routeForRegion(region, undefined, budget);
    return {
      ...route,
      status: budget === "budget_exhausted" ? "BUDGET_FUSE_TRIPPED" : "READY",
      throttled_fallback: budget !== "normal",
      ...(budget === "normal"
        ? {}
        : {
            qos_directive: budget === "budget_exhausted" ? this.exhaustedDirective : this.throttledDirective
          })
    };
  }

  evaluateStyleConsistency(baselineSamples: readonly string[], candidateSamples: readonly string[]): StyleConsistencyMetrics {
    const baseArr = [...baselineSamples];
    const candArr = [...candidateSamples];
    const baseLengths = baseArr.map((sample) => [...sample].length);
    const candidateLengths = candArr.map((sample) => [...sample].length);
    const baseText = baseArr.join(" ");
    const candidateText = candArr.join(" ");
    const baseChars = Math.max(chars(baseArr), 1);
    const candidateChars = Math.max(chars(candArr), 1);
    const basePunct = (baseText.match(PUNCTUATION) ?? []).length / baseChars;
    const candidatePunct = (candidateText.match(PUNCTUATION) ?? []).length / candidateChars;
    const pronounSet = (text: string) => new Set((text.toLowerCase().match(PRONOUNS) ?? []));
    const basePronouns = pronounSet(baseText);
    const candidatePronouns = pronounSet(candidateText);
    const union = new Set([...basePronouns, ...candidatePronouns]);
    const overlap = [...basePronouns].filter((value) => candidatePronouns.has(value)).length;
    return {
      sentence_length_similarity: clamp01(similarity(average(baseLengths), average(candidateLengths))),
      punctuation_cadence_similarity: clamp01(similarity(basePunct, candidatePunct)),
      pronoun_consistency: union.size ? overlap / union.size : 1,
      zero_boilerplate_phrase_rate: clamp01(
        1 - (candidateText.match(BOILERPLATE) ?? []).length / Math.max(candArr.length, 1)
      ),
      semantic_cosine_similarity: clamp01(cosine(frequencies(baseArr), frequencies(candArr)))
    };
  }
}

export interface SessionWindowReminderResult {
  readonly break_reminder_due: boolean;
  readonly continuous_duration_ms: number;
  readonly control_signal?: {
    readonly signal_type: "policy_break_reminder";
    readonly payload: { readonly continuous_minutes: number; readonly threshold_minutes: number };
  };
  readonly directive?: string;
}

const DEFAULT_CONTINUITY_GAP_MS = 15 * 60 * 1000;
const DEFAULT_THRESHOLD_MS = 3 * 3600 * 1000;

/**
 * Neutral continuous-activity duration tracker (`ContinuousSessionWindowTimer`).
 * Emits a generic `policy_break_reminder` signal when uninterrupted activity exceeds configured threshold.
 */
export class ContinuousSessionWindowTimer {
  private sessionStartTsMs: number | null = null;
  private lastInteractionTsMs: number | null = null;
  readonly thresholdMs: number;
  readonly continuityGapMs: number;

  constructor(
    private readonly clock: Pick<IVirtualClock, "nowMs">,
    options: {
      thresholdMs?: number;
      maxCeilingMs?: number;
      continuityGapMs?: number;
      directiveBuilder?: (durationMs: number) => string;
    } = {}
  ) {
    const rawThreshold =
      options.thresholdMs !== undefined && Number.isFinite(options.thresholdMs) && options.thresholdMs > 0
        ? options.thresholdMs
        : DEFAULT_THRESHOLD_MS;
    this.thresholdMs =
      options.maxCeilingMs !== undefined && Number.isFinite(options.maxCeilingMs) && options.maxCeilingMs > 0
        ? Math.min(rawThreshold, options.maxCeilingMs)
        : rawThreshold;
    this.continuityGapMs =
      options.continuityGapMs !== undefined && Number.isFinite(options.continuityGapMs) && options.continuityGapMs > 0
        ? options.continuityGapMs
        : DEFAULT_CONTINUITY_GAP_MS;
    this.directiveBuilder = options.directiveBuilder;
  }

  private readonly directiveBuilder?: (durationMs: number) => string;

  recordInteraction(): SessionWindowReminderResult {
    const now = this.clock.nowMs();
    if (
      this.lastInteractionTsMs === null ||
      now < this.lastInteractionTsMs ||
      now - this.lastInteractionTsMs >= this.continuityGapMs
    ) {
      this.sessionStartTsMs = now;
    }
    this.lastInteractionTsMs = now;
    const continuous = Math.max(0, now - (this.sessionStartTsMs ?? now));
    if (continuous < this.thresholdMs) {
      return { break_reminder_due: false, continuous_duration_ms: continuous };
    }
    return {
      break_reminder_due: true,
      continuous_duration_ms: continuous,
      control_signal: {
        signal_type: "policy_break_reminder",
        payload: {
          continuous_minutes: Math.floor(continuous / 60_000),
          threshold_minutes: Math.floor(this.thresholdMs / 60_000)
        }
      },
      ...(this.directiveBuilder ? { directive: this.directiveBuilder(continuous) } : {})
    };
  }

  reset(): void {
    this.sessionStartTsMs = null;
    this.lastInteractionTsMs = null;
  }
}
