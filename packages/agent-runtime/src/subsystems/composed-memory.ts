import { randomUUID } from "node:crypto";
import {
  cognitionMemoryProviderFacet,
  type BeliefRevisionResult,
  type CognitionCore,
  type InMemoryCognitiveMemoryProvider,
  type VirtualClock
} from "@kernelbrand/cognition-core";
import { sortFacetsByPriority, type ExtensionHostView } from "@kernelbrand/extension-core";
import type { AudienceScope, CognitionMemoryQuery, CognitionMemoryRecord, CognitionMemoryTier, PrincipalTrust } from "@kernelbrand/protocol";
import type { ManagedTurnContext } from "./composed-turn.js";
import type { AgentActivePlan } from "./intrinsic-tools.js";

export interface ObservedMemorySourceEvent {
  event_id: string;
  redacted_at_ts_ms: null;
  principal_trust: PrincipalTrust;
  summary_text: string;
}

interface ComposedMemoryDependencies {
  host: ExtensionHostView;
  clock: VirtualClock;
  defaultMemory: InMemoryCognitiveMemoryProvider;
  cognition: CognitionCore;
  storedEvents: Map<string, ObservedMemorySourceEvent>;
  getTurnContext(): ManagedTurnContext | undefined;
  memoryPremises(explicit?: readonly string[]): readonly string[] | undefined;
  getActivePlan(): AgentActivePlan | null;
  setActivePlan(plan: AgentActivePlan): void;
}

export class ComposedMemory {
  constructor(private readonly dependencies: ComposedMemoryDependencies) {}

  async retrieveMemories(
    query: CognitionMemoryQuery,
    signal?: AbortSignal
  ): Promise<readonly CognitionMemoryRecord[]> {
    const resolvedQuery: CognitionMemoryQuery = {
      ...query,
      nowMs: query.nowMs ?? this.dependencies.clock.nowMs()
    };
    const mounted = sortFacetsByPriority(this.dependencies.host.listFacets(cognitionMemoryProviderFacet)).filter((entry) =>
      this.dependencies.host.allowsAudienceScope(entry.packageId, resolvedQuery.audienceScope, entry.facetId)
    );
    if (mounted.length === 0) {
      return this.dependencies.defaultMemory.retrieve(resolvedQuery, signal);
    }
    const merged = new Map<string, CognitionMemoryRecord>();
    for (const entry of mounted) {
      const records = await this.dependencies.host.invokeFacetAsync(entry, (provider) => provider.retrieve(resolvedQuery, signal));
      for (const rec of records ?? []) {
        if (!resolvedQuery.includeInvalidated && rec.validityStatus && rec.validityStatus !== "active") {
          continue;
        }
        if (
          !resolvedQuery.includeInvalidated &&
          resolvedQuery.nowMs !== undefined &&
          ((rec.validFromMs !== undefined && resolvedQuery.nowMs < rec.validFromMs) ||
            (rec.validUntilMs !== undefined && resolvedQuery.nowMs >= rec.validUntilMs))
        ) {
          continue;
        }
        if (
          (resolvedQuery.audienceScope === "only_owner" ||
            rec.audienceScope === "public_all" ||
            rec.audienceScope === resolvedQuery.audienceScope) &&
          !merged.has(rec.memoryId)
        ) {
          merged.set(rec.memoryId, rec);
        }
      }
    }
    return [...merged.values()].slice(0, resolvedQuery.limit ?? 8);
  }

  async proposeMemory(
    params: {
      content: string;
      memoryTier: CognitionMemoryTier;
      interactionFrame?: string;
      sourceEventId?: string;
      audienceScope?: AudienceScope;
      basedOnMemoryIds?: readonly string[];
      premiseQuantifier?: "all_of" | "any_of";
      minPremiseCount?: number;
      validFromMs?: number;
      validUntilMs?: number;
    },
    signal?: AbortSignal
  ): Promise<{ accepted: boolean; reason?: string; record?: CognitionMemoryRecord }> {
    const obs = this.dependencies.getTurnContext()?.observation;
    const sourceEventId = params.sourceEventId ?? obs?.eventId ?? `evt_mem_${randomUUID()}`;
    const audienceScope = params.audienceScope ?? obs?.audienceScope ?? "only_owner";
    const activeTaint = this.dependencies.getTurnContext()?.getActiveTaint() ?? obs?.taintLevel ?? "trusted_owner";
    const effectiveBasedOn = this.dependencies.memoryPremises(params.basedOnMemoryIds);

    if (!this.dependencies.storedEvents.has(sourceEventId)) {
      this.dependencies.storedEvents.set(sourceEventId, {
        event_id: sourceEventId,
        redacted_at_ts_ms: null,
        principal_trust: obs?.principalTrust ?? "owner_verified",
        summary_text: params.content
      });
    }

    const current = this.dependencies.cognition.coordinator.getSnapshot();
    const verdict = this.dependencies.cognition.coordinator.submitProposal({
      proposal_id: `mem:${randomUUID()}`,
      domain: "D3_MEMORY_PROJECTION",
      base_rev: current.domain_revs.D3_MEMORY_PROJECTION,
      interaction_frame: params.interactionFrame ?? obs?.interactionFrame,
      memory_tier: params.memoryTier,
      epistemic_type: activeTaint === "trusted_owner" ? "observed_firsthand" : "reported_hearsay",
      taint_level: activeTaint,
      source_event_ids: [sourceEventId],
      ...(effectiveBasedOn && effectiveBasedOn.length > 0
        ? { based_on_memory_ids: [...effectiveBasedOn] }
        : {}),
      payload: { content_text: params.content }
    });
    if (!verdict.accepted) {
      return { accepted: false, reason: verdict.reason };
    }

    const record: CognitionMemoryRecord = {
      memoryId: `mem_${randomUUID()}`,
      content: params.content,
      memoryTier: params.memoryTier,
      audienceScope,
      createdAtMs: this.dependencies.clock.nowMs(),
      sourceEventIds: [sourceEventId],
      taintLevel: activeTaint,
      validityStatus: "active",
      ...(effectiveBasedOn && effectiveBasedOn.length > 0
        ? { basedOnMemoryIds: [...effectiveBasedOn] }
        : {}),
      ...(params.premiseQuantifier ? { premiseQuantifier: params.premiseQuantifier } : {}),
      ...(params.minPremiseCount !== undefined ? { minPremiseCount: params.minPremiseCount } : {}),
      ...(params.validFromMs !== undefined ? { validFromMs: params.validFromMs } : {}),
      ...(params.validUntilMs !== undefined ? { validUntilMs: params.validUntilMs } : {})
    };
    const mounted = sortFacetsByPriority(this.dependencies.host.listFacets(cognitionMemoryProviderFacet)).filter((entry) =>
      this.dependencies.host.allowsAudienceScope(entry.packageId, audienceScope, entry.facetId)
    );
    if (mounted.length === 0) {
      this.dependencies.defaultMemory.store(record);
    } else {
      let storedInExternal = false;
      for (const entry of mounted) {
        if (!entry.implementation.store) continue;
        await this.dependencies.host.invokeFacetAsync(entry, (provider) => provider.store!(record, signal));
        storedInExternal = true;
      }
      if (!storedInExternal) {
        this.dependencies.defaultMemory.store(record);
      }
    }
    return { accepted: true, record };
  }

  async reviseMemory(
    params: {
      targetMemoryId: string;
      relation: "supersedes" | "contradicts";
      replacementContent?: string;
      memoryTier?: CognitionMemoryTier;
      interactionFrame?: string;
      sourceEventId?: string;
      audienceScope?: AudienceScope;
      reason?: string;
    },
    signal?: AbortSignal
  ): Promise<{
    accepted: boolean;
    reason?: string;
    invalidatedMemoryIds: readonly string[];
    pausedTaskIds: readonly string[];
    replacementRecord?: CognitionMemoryRecord;
    coordinatorResult?: BeliefRevisionResult;
  }> {
    const obs = this.dependencies.getTurnContext()?.observation;
    const sourceEventId = params.sourceEventId ?? obs?.eventId ?? `evt_memrev_${randomUUID()}`;
    const audienceScope = params.audienceScope ?? obs?.audienceScope ?? "only_owner";
    const activeTaint = this.dependencies.getTurnContext()?.getActiveTaint() ?? obs?.taintLevel ?? "trusted_owner";
    const nowMs = this.dependencies.clock.nowMs();

    if (!this.dependencies.storedEvents.has(sourceEventId)) {
      this.dependencies.storedEvents.set(sourceEventId, {
        event_id: sourceEventId,
        redacted_at_ts_ms: null,
        principal_trust: obs?.principalTrust ?? "owner_verified",
        summary_text: params.replacementContent ?? `Revise memory ${params.targetMemoryId}`
      });
    }

    const coordinatorResult = await this.dependencies.cognition.reviseBeliefAsync(
      {
        target_memory_id: params.targetMemoryId,
        relation: params.relation,
        ...(params.replacementContent
          ? {
              replacement_memory: {
                memoryId: `mem_${randomUUID()}`,
                content: params.replacementContent,
                memoryTier: params.memoryTier ?? "semantic_fact",
                audienceScope
              }
            }
          : {}),
        interaction_frame: params.interactionFrame ?? obs?.interactionFrame,
        source_event_ids: [sourceEventId],
        taint_level: activeTaint,
        ...(params.reason ? { reason: params.reason } : {})
      },
      signal
    );

    if (!coordinatorResult.accepted) {
      return {
        accepted: false,
        reason: coordinatorResult.reason,
        invalidatedMemoryIds: [],
        pausedTaskIds: [],
        coordinatorResult
      };
    }

    // Remove invalidated memories from active turn context so subsequent steps in the same turn don't bind to them.
    const turn = this.dependencies.getTurnContext();
    if (turn) {
      for (const invId of coordinatorResult.invalidated_memory_ids) {
        turn.exposedMemoryIds.delete(invId);
      }
    }

    const activePlan = this.dependencies.getActivePlan();
    if (
      activePlan?.basedOnMemoryIds?.some((memId) =>
        coordinatorResult.invalidated_memory_ids.includes(memId)
      )
    ) {
      this.dependencies.setActivePlan({
        ...activePlan,
        steps: activePlan.steps.map((s) =>
          s.status === "in_progress" || s.status === "pending" ? { ...s, status: "blocked" } : s
        ),
        updatedAtMs: nowMs
      });
    }

    this.dependencies.cognition.taskWorker.hydrateFromCoordinator();

    let replacementRecord: CognitionMemoryRecord | undefined;
    if (coordinatorResult.replacement_memory_id && params.replacementContent) {
      replacementRecord = {
        memoryId: coordinatorResult.replacement_memory_id,
        content: params.replacementContent,
        memoryTier: params.memoryTier ?? "semantic_fact",
        audienceScope,
        createdAtMs: nowMs,
        sourceEventIds: [sourceEventId],
        taintLevel: activeTaint,
        validityStatus: "active",
        ...(params.relation === "supersedes"
          ? { supersedesMemoryId: params.targetMemoryId }
          : { contradictsMemoryId: params.targetMemoryId })
      };
    }

    return {
      accepted: true,
      invalidatedMemoryIds: coordinatorResult.invalidated_memory_ids,
      pausedTaskIds: coordinatorResult.paused_task_ids,
      ...(replacementRecord ? { replacementRecord } : {}),
      coordinatorResult
    };
  }
}
