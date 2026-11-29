import { allowedCollections, profileMounts, searchKnowledge } from "./knowledge-service.js";
import {
  cognitionAttentionArbitratorFacet,
  cognitionContextContributorFacet,
  perceptionFilterFacet,
  sortFacetsByPriority
} from "@ai0/sdk";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { PendingExpressionDelivery } from "@ai0/expression-core";
import { resolveSessionProfile, selectReadableSnapshot, type DynamicBlackboardSlotInput } from "@ai0/cognition-core";
import { getEffectiveModelContextWindow } from "@ai0/model-providers";
import {
  ExpressionEnvelopeSchema,
  PolicyGateVerdictSchema,
  type AudienceScope,
  type CommunicativeIntentEnvelope,
  type PolicyGateVerdict,
  type SensorModality,
  type VenueType
} from "@ai0/protocol";
import {
  compileStudioPrompt,
  CoordinatorStorageMutator,
  ensureOrthogonalStores,
  readConsoleStudioConfig,
  readInstanceArchiveConfig,
  readInstanceProfileConfig,
  resolveBoundProviderModel,
  resolveInstanceTurnModelBinding,
  resolveRolePreset
} from "@ai0/storage";
import { decodeLorebookSimulation } from "./asset-bundler.js";
import { projectTurnTrace } from "./trace-projector.js";
import {
  channelInference,
  planDialogueWindow,
  selectResponseContract,
  type DialogueSynthesisInput,
  type PromptSourcePart
} from "./channel-inference.js";
import { resolveProviderConfig } from "./runtime-provider.js";
import { projectContinuousState } from "./state-observation.js";
import type { Ai0DaemonRuntime } from "./daemon-runtime.js";
import { InstanceNotAwakenedError, type ChannelTurnExecutionOptions, type ChannelTurnInput } from "./channel-turn-contracts.js";

interface ChannelTurnState {
  attention: Map<string, { channelId: string | null; switchedAt: number }>;
  lastIntentEventId: Map<string, string>;
  allowDeterministicSandbox: boolean;
  dialogueModelPackageId?: string;
}

export async function handleChannelTurn(
  runtime: Ai0DaemonRuntime,
  state: ChannelTurnState,
  input: ChannelTurnInput,
  options: ChannelTurnExecutionOptions
) {
  const isSandbox = input.mode === "sandbox";
  const modeKey = isSandbox ? "sandbox" : "live";
  const traceLease = runtime.modelRequests[modeKey].lease();
  if (!options.preview && !isSandbox && !runtime.hasActiveInstance) throw new InstanceNotAwakenedError();
  const lifetime = runtime.targetSignal(modeKey);
  const signal = options.signal
    ? AbortSignal.any([options.signal, lifetime])
    : lifetime;
  signal.throwIfAborted();

  const { storage, retriever, clock, agent, coordinator, extensions: host, target } = runtime.selectTarget(modeKey);

  const channelId = input.channel_id?.trim() || runtime.fallbackChannelId();
  const venue: VenueType = input.venue_type ?? "private_1on1";
  const requestedCeiling: AudienceScope =
    input.audience_scope ?? (venue === "public_livestream" ? "public_all" : "only_owner");
  const principal = input.principalId === "owner:local" ? "owner_verified" : "stranger";
  const modality: SensorModality = input.modality ?? "text";
  const nowMs = clock.nowMs();
  const eventId = options.eventId ?? "evt_channel_" + randomUUID();

  // Orthogonal UMO -> Profile -> Provider resolution
  const { infrastructure, instanceProfiles } = ensureOrthogonalStores(runtime.instanceDir, runtime.hostDir);
  const sessionKey = input.thread ?? input.principalId ?? "owner:local";
  const resolved = resolveSessionProfile({
    channelId,
    venueType: venue,
    sessionKey,
    maxAudienceCeiling: requestedCeiling,
    config: instanceProfiles
  });
  const audience: AudienceScope = resolved.route.effectiveAudienceScope;
  const archiveConfig = readInstanceArchiveConfig(runtime.instanceDir);
  const { manifest } = archiveConfig;
  const sessionId = createHash("sha256")
    .update(JSON.stringify([manifest.instance_id, target, channelId, sessionKey]))
    .digest("hex");
  const explicitArchiveOverride = manifest.capability_slot_overrides?.reasoning?.mode === "Override";
  const profileBinding = resolved.route.primaryChat;
  const profileConfig = explicitArchiveOverride
    ? undefined
    : resolveProviderConfig(infrastructure, profileBinding, runtime.hostDir, sessionId);
  const archiveBinding = profileConfig
    ? undefined
    : resolveInstanceTurnModelBinding(manifest, instanceProfiles, infrastructure, runtime.hostDir).consciousness;
  const routedBinding = profileConfig
    ? profileBinding
    : archiveBinding ?? (explicitArchiveOverride ? undefined : profileBinding);
  const dynamicLlmConfig = profileConfig ??
    resolveProviderConfig(infrastructure, archiveBinding, runtime.hostDir, sessionId);

  const routedModel = resolveBoundProviderModel(routedBinding, infrastructure)?.model;

  if (!options.preview) {
    storage.appendEvent({
      event_id: eventId,
      wall_ts_ms: Date.now(),
      virtual_ts_ms: nowMs,
      source_channel_id: channelId,
      principal_id: input.principalId ?? "unknown",
      principal_trust: principal,
      venue_type: venue,
      audience_scope: audience,
      event_category: "perception_committed",
      modality,
      summary_text: input.text,
      payload_json: JSON.stringify({
        venue,
        audience,
        modality,
        thread: input.thread,
        session_key: sessionKey,
        profile_id: resolved.route.profileId,
        matched_rule_id: resolved.route.matchedRuleId
      }),
      state_rev_after: coordinator.getSnapshot().state_rev,
      active_modules_mask: 31
    });

    runtime.adminServer.broadcastTelemetry(
      "[EVENT]",
      {
        event_id: eventId,
        channel_id: channelId,
        venue_type: venue,
        audience_scope: audience,
        profile_id: resolved.route.profileId,
        routed_model: routedModel?.modelId ?? null,
        ...(options.eventId ? {} : { summary_text: input.text })
      },
      target,
      nowMs
    );
  }

  // Stage 1: Gate & Perception Policy Filters
  options.onStage?.("gate");
  const policyVerdicts: PolicyGateVerdict[] = [];
  let policyGateStatus: "PASS" | "INTERCEPTED_POLICY" = "PASS";
  let suppressedReplyText: string | undefined;
  let filteredText = input.text;

  for (const filterEntry of sortFacetsByPriority(host.listFacets(perceptionFilterFacet))) {
    if (!host.allowsAudienceScope(filterEntry.packageId, audience, filterEntry.facetId)) continue;
    const filterResult = await host.invokeFacetAsync(filterEntry, (facet) =>
      facet.onEvent(
        {
          lifecycle: "commit",
          text: filteredText,
          virtual_ts_ms: nowMs
        },
        channelId,
        nowMs
      )
    );
    signal.throwIfAborted();
    if (filterResult?.kind === "suppress") {
      policyGateStatus = "INTERCEPTED_POLICY";
      policyVerdicts.push({
        gate_id: filterEntry.packageId,
        status: "INTERCEPTED_POLICY",
        reason: "PERCEPTION_FILTER_SUPPRESSED"
      });
      suppressedReplyText = "Input handled by local policy guard.";
      break;
    }
    if (filterResult?.kind === "pass" && typeof filterResult.event?.text === "string") {
      filteredText = filterResult.event.text;
      policyVerdicts.push({ gate_id: filterEntry.packageId, status: "PASS" });
    }
  }

  if (options.preview && policyGateStatus === "INTERCEPTED_POLICY") {
    throw new Error("Local intervention handles this input without model inference");
  }

  const studioConfig = options.preview ?? readConsoleStudioConfig(runtime.instanceDir);
  const snapBefore = coordinator.getSnapshot();
  const stateRevBefore = snapBefore.state_rev;
  const preState = { ...snapBefore.D2_CONTINUOUS_STATES.values };
  const primaryRoleMeta = resolveRolePreset(
    resolved.profile.roleArchetype || studioConfig.agentStudio.primaryRole
  );
  const effectivePublicMask =
    resolved.route.socialMaskActive || audience !== "only_owner" || principal !== "owner_verified";
  const response = selectResponseContract(host, studioConfig.agentStudio.responseContract, audience);
  const continuous = runtime.getContinuousStates(modeKey);

  const previousFocus = state.attention.get(target);
  const attentionFacet = !options.preview && host.listFacets(cognitionAttentionArbitratorFacet)[0];
  const focus =
    attentionFacet &&
    host.invokeFacet(attentionFacet, (facet) =>
      facet.arbitrate({
        candidates: [
          ...new Set([
            channelId,
            ...runtime.channelGateway.listConnections(modeKey).map((connection) => connection.channel_id)
          ])
        ].map((id) => ({
          channel_id: id,
          salience: Number(id === channelId),
          urgent_priority: id === channelId && policyGateStatus === "INTERCEPTED_POLICY"
        })),
        current_channel_id: previousFocus?.channelId ?? null,
        last_switch_ts_ms: previousFocus?.switchedAt ?? nowMs,
        now_ts_ms: nowMs,
        events: [{ channel_id: channelId, event_type: "perception_committed" }]
      })
    );
  if (focus && focus.switched) {
    state.attention.set(target, { channelId: focus.selected_channel_id, switchedAt: nowMs });
    runtime.adminServer.broadcastTelemetry("[SYS]", { action: "attention_focus", ...focus }, target, nowMs);
  }

  // Stage 2: Memory & Knowledge Recall
  options.onStage?.("recall");
  const retrieval = retriever.retrieve({
    query_text: filteredText,
    audience_scope: audience,
    principal_trust: principal,
    current_virtual_ts: nowMs
  });
  const recalledMemories = retrieval.recalled_memories.map((memory) => ({
    memory_id: memory.memory_id,
    memory_tier: memory.memory_tier,
    epistemic_type: memory.epistemic_type,
    visibility_scope: memory.visibility_scope,
    taint_level: memory.taint_level,
    score: memory.score,
    content_text: memory.content_text,
    source_event_ids: storage
      .getMemoryLineage(memory.memory_id)
      .filter((edge) => edge.child_memory_id === memory.memory_id && edge.parent_type === "event")
      .map((edge) => edge.parent_id)
  }));

  const collections = allowedCollections(
    storage,
    profileMounts(storage, resolved.profile),
    audience,
    principal === "owner_verified"
  );
  const allowedFn = () => (options.preview ? collections : eventKnowledgeCollections(runtime.instanceDir, storage, eventId));
  const rawKbHits = filteredText
    ? await searchKnowledge(runtime, storage, filteredText, collections, signal, allowedFn)
    : { results: [] };
  signal.throwIfAborted();
  const currentAllowed = allowedFn();
  const knowledgeHits = rawKbHits.results.filter(
    (h) =>
      currentAllowed.includes(h.collectionId) &&
      h.score >= instanceProfiles.capabilities.knowledge.honestForgetThreshold
  );
  const knowledgeEvidence = knowledgeHits.map((hit, index) => ({
    markerNum: index + 1,
    marker: `K${index + 1}`,
    chunkId: hit.chunkId,
    title: hit.title,
    excerpt: hit.excerpt
  }));

  // Stage 3: Blackboard & Context Compilation
  options.onStage?.("blackboard");
  const observation = await projectContinuousState(host, continuous, studioConfig.agentStudio.scheduleAnchors, audience);
  signal.throwIfAborted();
  const computeEnergy = observation.computeEnergy ?? 1;
  const stateValence = observation.stateValence ?? 0;

  const compiledStudioPrompt = compileStudioPrompt(studioConfig, {
    audienceScope: effectivePublicMask ? "public_all" : "only_owner",
    venueType: venue,
    platform: channelId,
    continuousStates: effectivePublicMask ? undefined : continuous
  });

  const history = snapBefore.D1_WORKING_TURN.recent_turns;
  const modelWindow = getEffectiveModelContextWindow(dynamicLlmConfig);
  const canReplay = (turn: (typeof history)[number]) => {
    const event = storage.getEventById(turn.event_id.replace(/:w1$/, ""));
    if (
      !event ||
      event.redacted_at_ts_ms !== null ||
      event.source_channel_id !== channelId ||
      event.principal_id !== input.principalId ||
      event.audience_scope !== audience
    ) {
      return false;
    }
    try {
      const meta = JSON.parse(event.payload_json);
      return (
        !meta?.channel_process_redacted &&
        meta?.thread === input.thread &&
        meta?.profile_id === resolved.profile.id &&
        !(turn.role === "assistant" && meta.knowledge_consulted)
      );
    } catch {
      return false;
    }
  };

  const windowPlan = planDialogueWindow(
    dynamicLlmConfig,
    { userText: filteredText, compiledBlackboardText: "" },
    resolved.route.maxContextTokens
  );
  const effectiveBlackboardBudget = windowPlan?.useModelWindow
    ? windowPlan.maxInputTokens
    : resolved.route.maxContextTokens || studioConfig.agentStudio.maxBlackboardTokens || 2_200;

  const replayableTurns = effectivePublicMask ? [] : history.filter(canReplay);
  let workingTurnText = "";
  if (!effectivePublicMask) {
    if (modelWindow === undefined) {
      workingTurnText = replayableTurns
        .slice(-24)
        .map((turn) => `${turn.role}: ${turn.text}`)
        .join("\n");
    } else {
      const charCap = Math.max(0, Math.floor((windowPlan?.maxInputTokens ?? 4096) * 2.2));
      const picked: string[] = [];
      let usedChars = 0;
      for (let i = replayableTurns.length - 1; i >= 0; i--) {
        const line = `${replayableTurns[i]!.role}: ${replayableTurns[i]!.text}`;
        if (usedChars + line.length > charCap) break;
        picked.unshift(line);
        usedChars += line.length + 1;
      }
      workingTurnText = picked.join("\n");
    }
  }

  const extraSlots: DynamicBlackboardSlotInput[] = [];
  const promptSources: PromptSourcePart[] = compiledStudioPrompt.bricks.map((brick) => ({
    id: "studio/" + brick.id,
    version: createHash("sha256")
      .update(studioConfig.agentStudio.promptBricks.find((item) => item.id === brick.id)?.template ?? "")
      .digest("hex"),
    field: "system",
    authority: "host_profile",
    source: brick.source,
    text: brick.rendered,
    budget: brick.maxTokens,
    disposition: brick.reason ?? "included"
  }));

  if (!effectivePublicMask && studioConfig.agentStudio.referenceBooks.length > 0) {
    const refEntries = studioConfig.agentStudio.referenceBooks.map((item) => ({
      entry_id: item.id,
      keys: item.keys,
      secondary_keys: item.secondaryKeys,
      content: item.content,
      enabled: item.enabled,
      priority: item.priority,
      recursive_depth: 3,
      max_token_budget: item.tokenBudget
    }));
    const activated = await decodeLorebookSimulation(host, refEntries, filteredText).catch(() => []);
    if (activated.length > 0) {
      const refText = activated
        .map((entry) =>
          typeof entry === "object" && entry !== null && "content" in entry
            ? String((entry as { content: unknown }).content)
            : JSON.stringify(entry)
        )
        .filter(Boolean)
        .join("\n");
      if (refText) {
        extraSlots.push({ slot_id: "slot.reference_books", content: refText, max_tokens: 400, priority: 75 });
        promptSources.push({
          id: "studio/reference_books",
          version: "1",
          field: "system",
          authority: "host_profile",
          source: "reference_books",
          text: refText,
          budget: 400,
          disposition: "included"
        });
      }
    }
  }

  for (const contrib of sortFacetsByPriority(host.listFacets(cognitionContextContributorFacet))) {
    if (!host.allowsAudienceScope(contrib.packageId, audience, contrib.facetId)) continue;
    const readable = selectReadableSnapshot(host, contrib.packageId, snapBefore);
    const contributed = await host.invokeFacetAsync(contrib, (facet) =>
      facet.contributeToBlackboard(readable, 240, { text: filteredText })
    );
    if (contributed?.text) {
      extraSlots.push({ slot_id: contributed.slot_id, content: contributed.text, max_tokens: 240, priority: 85 });
    }
    if (contributed?.policy_verdict) {
      const verdict = PolicyGateVerdictSchema.safeParse({ ...contributed.policy_verdict, gate_id: contrib.packageId });
      if (!verdict.success) continue;
      policyVerdicts.push(verdict.data);
      if (verdict.data.status === "INTERCEPTED_POLICY") policyGateStatus = "INTERCEPTED_POLICY";
    }
  }

  signal.throwIfAborted();
  if (!options.preview && policyGateStatus === "INTERCEPTED_POLICY") {
    const ym = new Date(nowMs).toISOString().slice(0, 7);
    storage.incrementPolicyInterventionCount(ym);
  }

  const compiledBlackboard = await agent.blackboardCompiler.compile(
    snapBefore,
    {
      max_total_tokens: effectiveBlackboardBudget,
      tier0_safety_invariants: "",
      narrative_self_text: archiveConfig.narrative,
      memory_projection_text: recalledMemories.slice(0, 6).map((m) => m.content_text).join("\n"),
      ...(windowPlan?.useModelWindow
        ? { slot_token_budgets: { "slot.tier1_working_turn": Math.max(520, effectiveBlackboardBudget - 1_200) } }
        : {}),
      ...(workingTurnText
        ? { slot_content: { "slot.tier1_working_turn": workingTurnText } }
        : {}),
      ...(extraSlots.length > 0 ? { extra_slots: extraSlots } : {})
    },
    audience
  );
  signal.throwIfAborted();

  const routeDecision = runtime.computeRouter.routeForRegion("W1_fast_dialogue", computeEnergy, 1.0);
  const routedModelId = dynamicLlmConfig?.model ?? routedModel?.modelId ?? "";

  const contextData: Record<string, string> = {};
  for (const slot of compiledBlackboard.slots) {
    if (!slot.locked && slot.content) contextData[slot.slot_id] = slot.content;
  }

  // Stage 4: Generating via ComposedAgentRuntime.runScopedTurn
  options.onStage?.("generating");
  let surfaceUtterance = suppressedReplyText ?? "";
  let chosenStrategy = "policy_guard_interception";
  let rationaleText = chosenStrategy;
  let providerUsed = "local";
  let modelUsed = "policy-guard";
  let usage: import("@ai0/protocol").ChannelTokenUsage | undefined;
  let proposedImpulse: Record<string, string> = {};

  if (suppressedReplyText === undefined) {
    const infer = channelInference({
      studio: studioConfig,
      host,
      agent,
      response,
      currentStudio: options.preview ? undefined : () => readConsoleStudioConfig(runtime.instanceDir),
      upstream: runtime.channelUpstream,
      fallbackModel: runtime.channelFallbackModel,
      modelPackageId: state.dialogueModelPackageId,
      sandboxFallback: state.allowDeterministicSandbox,
      preview: Boolean(options.preview),
      trace: options.preview ? undefined : traceLease,
      channelId,
      sessionId,
      principalId: input.principalId,
      principalTrust: principal
    });

    const synthesisInput: DialogueSynthesisInput = {
      stepId: eventId,
      userText: filteredText,
      compiledBlackboardText: compiledBlackboard.compiled_prompt_text,
      personaName: studioConfig.agentStudio.displayName,
      coreSystemPrompt: studioConfig.agentStudio.coreSystemPrompt
        ? [
            primaryRoleMeta?.label ? `[Role: ${primaryRoleMeta.label}]` : "",
            studioConfig.agentStudio.coreSystemPrompt
          ]
            .filter(Boolean)
            .join("\n")
        : undefined,
      signaturePhrases: studioConfig.agentStudio.signaturePhrases,
      bannedCliches: studioConfig.agentStudio.bannedCliches,
      venueType: venue,
      audienceScope: audience,
      socialMaskActive: effectivePublicMask,
      stateValence,
      computeEnergy,
      throttledDowngraded: routeDecision.throttled_fallback,
      recalledMemorySnippets: recalledMemories.slice(0, 6).map((m) => m.content_text),
      knowledgeEvidence: knowledgeEvidence.map(({ marker, title, excerpt }) => ({ marker, title, excerpt })),
      contextData,
      promptSources,
      routedModelId,
      dynamicLlmConfig
    };

    const generated = await infer(synthesisInput, signal, options.onReasoning);
    signal.throwIfAborted();
    surfaceUtterance = generated.surface_utterance;
    chosenStrategy = typeof generated.chosen_strategy === "string" ? generated.chosen_strategy : "universal_agent_turn";
    rationaleText = typeof generated.rationale === "string" ? generated.rationale : chosenStrategy;
    providerUsed = generated.provider_used;
    modelUsed = generated.model_used;
    usage = generated.usage;

    const impulses = generated.projectStateImpulses?.(preState) ?? {};
    if (Object.keys(impulses).length > 0) {
      const nextValues: Record<string, number> = { ...preState };
      for (const [k, delta] of Object.entries(impulses)) {
        if (typeof delta === "number" && Number.isFinite(delta)) {
          proposedImpulse[k] = delta >= 0 ? `+${delta.toFixed(3)}` : delta.toFixed(3);
          nextValues[k] = Math.max(-1, Math.min(1, (nextValues[k] ?? 0) + delta));
        }
      }
      coordinator.submitProposal({
        proposal_id: `impulse:${eventId}`,
        domain: "D2_CONTINUOUS_STATES",
        base_rev: coordinator.getSnapshot().domain_revs.D2_CONTINUOUS_STATES,
        source_event_ids: [eventId],
        payload: { values: nextValues }
      });
    }
  }

  // Record user turn into D1_WORKING_TURN; assistant turn is committed upon delivery receipt confirmation
  coordinator.submitProposal({
    proposal_id: `turn_u:${eventId}`,
    domain: "D1_WORKING_TURN",
    base_rev: coordinator.getSnapshot().domain_revs.D1_WORKING_TURN,
    source_event_ids: [eventId],
    payload: { append_turn: { event_id: eventId, role: "user", text: input.text } }
  });

  const intentId = `int_${eventId}`;
  const communicativeIntent: CommunicativeIntentEnvelope = {
    intentId,
    correlationEventId: eventId,
    intent: "communicate",
    utterance: surfaceUtterance,
    deliveryConstraints: {
      audienceScope: audience
    }
  };

  const hasTargetChannel =
    runtime.channelGateway.listConnections(modeKey).some((connection) => connection.channel_id === channelId) ||
    runtime.channelGateway.negotiator.hasChannel(channelId);

  let expression;
  if (hasTargetChannel) {
    const dispatch = runtime.channelGateway.negotiator.negotiate(communicativeIntent, channelId);
    if (dispatch.status === "held_pending_compliant_channel") {
      throw new PendingExpressionDelivery(communicativeIntent, channelId);
    }
    expression = dispatch.envelope;
  } else {
    expression = ExpressionEnvelopeSchema.parse({
      intent_id: intentId,
      correlation_event_id: eventId,
      chunk_seq: 0,
      is_final: true,
      action_type: "speak",
      fallback_text: surfaceUtterance,
      delivery_constraints: communicativeIntent.deliveryConstraints,
      extensions: {}
    });
  }

  const snapAfter = coordinator.getSnapshot();
  const trace = projectTurnTrace({
    traceId: `trace_${eventId}`,
    targetInstance: target,
    turnEventId: eventId,
    virtualTsMs: nowMs,
    stateRevBefore,
    stateRevAfter: snapAfter.state_rev,
    principal,
    venueType: venue,
    audienceScope: audience,
    modality,
    summaryText: input.text,
    policyGateStatus,
    policyGateVerdicts: policyVerdicts,
    sqlAudienceFilterEnforced: retrieval.sql_audience_filter_enforced,
    recalledMemories,
    preState,
    proposedImpulse,
    clampedPostState: snapAfter.D2_CONTINUOUS_STATES.values,
    chosenStrategy,
    rationaleText,
    expression,
    deliveryReceipt: null
  });

  const usedMemoryIds = recalledMemories.map((m) => m.memory_id);
  const usedKnowledge = knowledgeEvidence.length > 0;

  storage.runInTransaction(() => {
    storage.saveTurnDecisionTrace(trace);
    if (usedMemoryIds.length > 0) {
      storage.sqlite
        .prepare("UPDATE event_log SET payload_json=json_set(payload_json,'$.used_memory_ids',json(?)) WHERE event_id=?")
        .run(JSON.stringify(usedMemoryIds), eventId);
    }
    if (usedKnowledge) {
      storage.sqlite
        .prepare("UPDATE event_log SET payload_json=json_set(payload_json,'$.knowledge_consulted',1) WHERE event_id=?")
        .run(eventId);
    }
    for (const s of knowledgeEvidence) {
      storage.sqlite
        .prepare(
          "INSERT OR IGNORE INTO knowledge_turn_sources(event_id,chunk_id,marker) SELECT ?,chunk_id,? FROM knowledge_chunks WHERE chunk_id=?"
        )
        .run(eventId, s.markerNum, s.chunkId);
    }
    if (
      principal === "owner_verified" &&
      audience === "only_owner" &&
      input.text.trim().length >= 8 &&
      !/(忘掉|遗忘|forget)/iu.test(input.text)
    ) {
      storage.insertMemoryWithLineage(
        {
          memory_id: `mem_${eventId}`,
          memory_tier: "episodic_experience",
          epistemic_type: "observed_firsthand",
          attributed_principal: "owner:local",
          visibility_scope: "only_owner",
          taint_level: "trusted_owner",
          content_text: `对话记录：${input.text.slice(0, 140)}`,
          created_virtual_ts: nowMs,
          last_recalled_ts: nowMs,
          valid_from_virtual_ts: nowMs,
          created_at_rev: snapAfter.state_rev
        },
        [{ parent_type: "event", parent_id: eventId, relation_type: "derived_from" }]
      );
    }
  });

  runtime.adminServer.broadcastTelemetry(
    "[TRACE]",
    { trace_id: trace.trace_id, rev: trace.state_rev_after },
    target,
    nowMs
  );
  if (!options.eventId) state.lastIntentEventId.set(expression.intent_id, eventId);

  return {
    event_id: eventId,
    expression,
    modelRequestId: [eventId, eventId + "/0"].find((id) => runtime.modelRequests[modeKey].has(id)),
    sources: runtime.knowledgeSources(modeKey, eventId),
    trace,
    compiledBlackboard,
    route: routeDecision,
    provider: { name: providerUsed, model: modelUsed },
    usage,
    resolvedRoute: { ...resolved.route, primaryChat: routedBinding ?? resolved.route.primaryChat }
  };
}

export function eventKnowledgeCollections(instanceDir: string, storage: CoordinatorStorageMutator, eventId: string) {
  const event = storage.getEventById(eventId);
  if (!event || event.redacted_at_ts_ms !== null) return [];
  const config = readInstanceProfileConfig(instanceDir);
  const profile = config.profiles.find((p) => p.id === JSON.parse(event.payload_json).profile_id);
  return allowedCollections(
    storage,
    profile ? profileMounts(storage, profile) : [],
    event.audience_scope,
    event.principal_trust === "owner_verified"
  );
}
