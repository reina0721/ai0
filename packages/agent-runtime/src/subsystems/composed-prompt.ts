import {
  cognitionContextContributorFacet,
  selectReadableSnapshot,
  type BlackboardCompiler,
  type DynamicBlackboardSlotInput,
  type ReadOnlyCognitiveSnapshot,
  type SessionGraphEngine
} from "@ai0/cognition-core";
import { sortFacetsByPriority, type ExtensionHostView } from "@ai0/extension-core";
import type { AgentPromptInput, AudienceScope, CognitionMemoryQuery, CognitionMemoryRecord } from "@ai0/protocol";
import type { AdmittedAgentObservation } from "./composed-agent.js";
import { DEFAULT_SESSION_ID } from "./composed-turn.js";
import type { AgentActivePlan } from "./intrinsic-tools.js";

export interface PendingAmbientOpportunity {
  stimulusId: string;
  source: string;
  audienceScope: AudienceScope;
  summaryText: string;
  observedAtMs: number;
}

interface ComposedPromptOptions {
  systemInvariant: string;
  developerInstructions?: string;
  activePlan: AgentActivePlan | null;
  sessionGraph: SessionGraphEngine;
  pendingOpportunities: PendingAmbientOpportunity[];
  autoRecallMemories: boolean;
  retrieveMemories(query: CognitionMemoryQuery): Promise<readonly CognitionMemoryRecord[]>;
  host: ExtensionHostView;
  blackboardCompiler: BlackboardCompiler;
  blackboardMaxTokens: number;
  enableSessionHistory: boolean;
}

export async function assembleComposedPromptInputs(
  options: ComposedPromptOptions,
  obs: AdmittedAgentObservation,
  snapshot: ReadOnlyCognitiveSnapshot
): Promise<AgentPromptInput[]> {
  const sessionId = obs.sessionId ?? DEFAULT_SESSION_ID;
  options.sessionGraph.ensureSession(sessionId, {
    channelId: obs.channelId,
    audienceScope: obs.audienceScope
  });

  const inputs: AgentPromptInput[] = [
    { id: "safety_invariant", source: "host.safety", version: "1", role: "system_invariant", content: options.systemInvariant }
  ];
  if (options.developerInstructions) {
    inputs.push({
      id: "developer_instructions",
      source: "host.developer",
      version: "1",
      role: "developer_frame",
      content: options.developerInstructions
    });
  }

  if (obs.audienceScope === "only_owner" && options.activePlan) {
    const planLines = [
      `[Plan ${options.activePlan.planId}] ${options.activePlan.goal}`,
      ...options.activePlan.steps.map((s) => `- [${s.status}] (${s.stepId}) ${s.title}`)
    ].join("\n");
    inputs.push({
      id: "d4_active_plan",
      source: "cognition.d4.plan",
      version: String(options.activePlan.updatedAtMs),
      role: "untrusted_observation",
      content: planLines
    });
  }

  const preemptedStack = options.sessionGraph.peekPreemptedGoals(sessionId);
  if (obs.audienceScope === "only_owner" && preemptedStack.length > 0) {
    inputs.push({
      id: "session_preempted_goals",
      source: "cognition.session_dag",
      version: String(preemptedStack.length),
      role: "untrusted_observation",
      content: preemptedStack
        .map((frame, i) => `[Preempted Goal #${i + 1}: ${frame.reason}] ${frame.goalSummary}`)
        .join("\n")
    });
  }

  const activeTaskList = Object.values(snapshot.D4_COMMITMENTS_TASKS.active_tasks);
  if (obs.audienceScope === "only_owner" && activeTaskList.length > 0) {
    const taskSummary = activeTaskList
      .map((t) => `[Task ${t.task_id} | ${t.status}] ${t.current_step_summary}`)
      .join("\n");
    inputs.push({
      id: "d4_active_tasks",
      source: "cognition.d4",
      version: String(snapshot.domain_revs.D4_COMMITMENTS_TASKS),
      role: "untrusted_observation",
      content: taskSummary
    });
  }

  // Inject opportunistic ambient stimuli compatible with current audienceScope
  const matchingOppIndices: number[] = [];
  for (let i = 0; i < options.pendingOpportunities.length; i++) {
    const opp = options.pendingOpportunities[i]!;
    if (obs.audienceScope === "only_owner" || opp.audienceScope === "public_all" || opp.audienceScope === obs.audienceScope) {
      matchingOppIndices.push(i);
    }
  }
  if (matchingOppIndices.length > 0) {
    const consumed = matchingOppIndices.map((i) => options.pendingOpportunities[i]!);
    for (let k = matchingOppIndices.length - 1; k >= 0; k--) {
      options.pendingOpportunities.splice(matchingOppIndices[k]!, 1);
    }
    inputs.push({
      id: "ambient_opportunities",
      source: "perception.ambient_stimulus",
      version: String(obs.observedAtMs),
      role: "untrusted_observation",
      content: consumed.map((o) => `[Ambient:${o.source}] ${o.summaryText}`).join("\n"),
      provenanceRefs: { eventIds: consumed.map((o) => o.stimulusId) }
    });
  }

  if (options.autoRecallMemories && obs.text.trim().length > 0) {
    const recalled = await options.retrieveMemories({
      query: obs.text,
      audienceScope: obs.audienceScope,
      limit: 5
    });
    if (recalled.length > 0) {
      inputs.push({
        id: "recalled_memories",
        source: "cognition.memory_provider",
        version: String(snapshot.domain_revs.D3_MEMORY_PROJECTION),
        role: "untrusted_observation",
        content: recalled.map((m) => `[${m.memoryTier}] ${m.content}`).join("\n"),
        provenanceRefs: {
          memoryIds: recalled.map((m) => m.memoryId)
        }
      });
    }
  }

  // Unified two-tier context compilation: collect cognition.context_contributor@1 slots and D2 state,
  // fit them under BlackboardCompiler's unified token budget, then feed into 4-lane ContextAssemblyCompiler.
  const extraSlots: Array<DynamicBlackboardSlotInput & { source: string; version: string }> = [];
  const entries = sortFacetsByPriority(options.host.listFacets(cognitionContextContributorFacet));
  for (const entry of entries) {
    if (!options.host.allowsAudienceScope(entry.packageId, obs.audienceScope, entry.facetId)) continue;
    const item = await options.host.invokeFacetAsync(entry, (facet) =>
      facet.contributeToBlackboard(selectReadableSnapshot(options.host, entry.packageId, snapshot), 256, {
        text: obs.text
      })
    );
    if (item?.text) {
      extraSlots.push({
        slot_id: item.slot_id,
        content: item.text,
        max_tokens: 256,
        priority: entry.implementation.priority,
        source: entry.packageId,
        version: String(entry.generation)
      });
    }
  }

  const hasContinuousStates = Object.keys(snapshot.D2_CONTINUOUS_STATES.values).length > 0;
  const hasCustomDomains = Boolean(snapshot.custom_domains && Object.keys(snapshot.custom_domains).length > 0);
  if (extraSlots.length > 0 || hasContinuousStates || hasCustomDomains) {
    const compiledBlackboard = await options.blackboardCompiler.compile(
      snapshot,
      {
        max_total_tokens: options.blackboardMaxTokens,
        tier0_safety_invariants: options.systemInvariant,
        include_custom_domains: true,
        slots: {
          "slot.tier1_working_turn": { max_tokens: 0, enabled: false },
          "slot.tier1_memory_projection": { max_tokens: 0, enabled: false },
          "slot.tier1_commitments_tasks": { max_tokens: 0, enabled: false },
          "slot.tier2_narrative_self": { max_tokens: 0, enabled: false },
          "slot.offline_background_activity": { max_tokens: 0, enabled: false }
        },
        extra_slots: extraSlots
      },
      obs.audienceScope
    );
    const sourceBySlot = new Map(extraSlots.map((s) => [s.slot_id, s]));
    for (const slot of compiledBlackboard.slots) {
      if (slot.locked || !slot.content) continue;
      const meta = sourceBySlot.get(slot.slot_id);
      inputs.push({
        id: slot.slot_id,
        source: meta?.source ?? "cognition.blackboard",
        version: meta?.version ?? String(snapshot.state_rev),
        role: "untrusted_observation",
        content: slot.content
      });
    }
  }

  // Multi-turn Session DAG lineage replay when session history is enabled or a sessionId was explicitly targeted
  const shouldIncludeHistory =
    obs.includeSessionHistory ?? (obs.sessionId !== undefined || options.enableSessionHistory);
  if (shouldIncludeHistory) {
    const lineage = options.sessionGraph.getCheckpointLineage(sessionId);
    if (lineage.length > 0) {
      const transcriptLines = lineage
        .slice(-12)
        .flatMap((cp) => {
          const lines: string[] = [];
          if (cp.userText) lines.push(`User: ${cp.userText}`);
          if (cp.assistantText) lines.push(`Assistant: ${cp.assistantText}`);
          return lines;
        })
        .join("\n");
      if (transcriptLines) {
        inputs.push({
          id: "session_history",
          source: "cognition.session_dag",
          version: String(lineage.length),
          role: "untrusted_observation",
          content: `[Prior Session Transcript (${sessionId})]\n${transcriptLines}`
        });
      }
    }
  }

  inputs.push({
    id: "user_turn",
    source: "channel",
    version: "1",
    role: "user",
    content: obs.contentParts ?? obs.text,
    provenanceRefs: {
      eventIds: [obs.eventId]
    }
  });
  return inputs;
}
