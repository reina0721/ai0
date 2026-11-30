import { describe, expect, it, vi } from "vitest";
import { ExtensionCoreHost } from "@kernelbrand/extension-core";
import type { CognitionMemoryRevisionOutcome } from "@kernelbrand/protocol";
import {
  accumulateAffectValenceAbelian,
  accumulateDriveSigmoidAbelian,
  AuthoritativeStateCoordinator,
  BlackboardCompiler,
  CognitionCore,
  cognitionConsolidationStrategyFacet,
  cognitionContextContributorFacet,
  cognitionMemoryProviderFacet,
  cognitionStateDynamicsFacet,
  ComputeQoSRouter,
  computeSensoryHabituation,
  ContinuousSessionWindowTimer,
  ContinuousStateMetaEngine,
  LiveInstanceClockTamperForbiddenError,
  SessionGraphEngine,
  ThreeDimensionalPolicyEngine,
  VirtualClock,
  W2AgencyTaskWorker,
  W3SleepReflectionWorker,
  type ReadableCognitiveSnapshot,
  type ReadOnlyCognitiveSnapshot
} from "../index.js";

describe("@kernelbrand/cognition-core universal cognitive sub-core", () => {
  it("keeps a dangling memory premise unchanged when no store confirms the revision target", () => {
    const core = new CognitionCore();
    const targetId = "mem_missing_premise";
    core.defaultMemory.store({
      memoryId: "mem_dependent",
      content: "A conclusion derived from an unavailable premise.",
      memoryTier: "semantic_fact",
      audienceScope: "only_owner",
      createdAtMs: 1,
      basedOnMemoryIds: [targetId]
    });
    const before = core.getSnapshot();

    try {
      const result = core.reviseBelief({
        target_memory_id: targetId,
        relation: "supersedes",
        extra_invalidated_memory_ids: [targetId],
        replacement_memory: {
          memoryId: "mem_replacement",
          content: "Corrected premise.",
          memoryTier: "semantic_fact",
          audienceScope: "only_owner"
        }
      });

      expect(result).toMatchObject({
        accepted: false,
        reason: "MEMORY_REVISION_TARGET_NOT_FOUND",
        invalidated_memory_ids: [],
        paused_task_ids: []
      });
      expect(result.replacement_memory_id).toBeUndefined();
      expect(core.getSnapshot()).toEqual(before);
      expect(core.defaultMemory.getById("mem_dependent")?.validityStatus).toBe("active");
      expect(core.defaultMemory.getById("mem_replacement")).toBeUndefined();
    } finally {
      core.stop();
    }
  });

  it("contains a rejected asynchronous provider result when revision is invoked synchronously", async () => {
    const host = new ExtensionCoreHost();
    let providerCalls = 0;
    host.mountPackage({
      manifest: {
        manifest_version: "2.0.0",
        extension_id: "example.async_revision",
        display_name: "Async revision",
        version: "1",
        author: "test",
        carrier_kind: "native_code_plugin",
        facets: [cognitionMemoryProviderFacet.id],
        permissions: {
          read_blackboard_domains: ["D3_MEMORY_PROJECTION"],
          propose_mutation_domains: ["D3_MEMORY_PROJECTION"],
          max_audience_scope: "only_owner",
          network_access: false
        }
      },
      activate(scope) {
        scope.contributeFacet(cognitionMemoryProviderFacet, {
          retrieve: () => [],
          async revise() {
            providerCalls++;
            throw new Error("provider rejected revision");
          }
        });
      }
    });
    const core = new CognitionCore({ host });
    const before = core.getSnapshot();
    try {
      const result = core.reviseBelief({ target_memory_id: "mem_async", relation: "contradicts" });
      expect(result).toMatchObject({ accepted: false, reason: "MEMORY_REVISION_TARGET_UNCONFIRMED" });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(providerCalls).toBe(1);
      expect(core.getSnapshot()).toEqual(before);
    } finally {
      core.stop();
    }
  });

  it("propagates caller cancellation while waiting on a memory provider", async () => {
    const host = new ExtensionCoreHost();
    let providerSignal: AbortSignal | undefined;
    let rejectRevision: ((reason: unknown) => void) | undefined;
    host.mountPackage({
      manifest: {
        manifest_version: "2.0.0",
        extension_id: "example.cancel_revision",
        display_name: "Cancellable revision",
        version: "1",
        author: "test",
        carrier_kind: "native_code_plugin",
        facets: [cognitionMemoryProviderFacet.id],
        permissions: {
          read_blackboard_domains: ["D3_MEMORY_PROJECTION"],
          propose_mutation_domains: ["D3_MEMORY_PROJECTION"],
          max_audience_scope: "only_owner",
          network_access: false
        }
      },
      activate(scope) {
        scope.contributeFacet(cognitionMemoryProviderFacet, {
          retrieve: () => [],
          revise(_input, signal) {
            providerSignal = signal;
            return new Promise<CognitionMemoryRevisionOutcome>((_resolve, reject) => { rejectRevision = reject; });
          }
        });
      }
    });
    const core = new CognitionCore({ host });
    const before = core.getSnapshot();
    const controller = new AbortController();
    const cancelReason = new DOMException("Cancelled by caller", "AbortError");
    const settled = vi.fn();
    try {
      const pending = core.reviseBeliefAsync({ target_memory_id: "mem_cancelled", relation: "contradicts" }, controller.signal);
      void pending.then(settled, settled);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(providerSignal?.aborted).toBe(false);

      controller.abort(cancelReason);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).toHaveBeenCalledExactlyOnceWith(cancelReason);
      expect(providerSignal?.reason).toBe(cancelReason);
      expect(core.getSnapshot()).toEqual(before);

      rejectRevision?.(cancelReason);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(host.getPackage("example.cancel_revision")?.status).toBe("active");
    } finally {
      rejectRevision?.(cancelReason);
      core.stop();
    }
  });

  it("restores saved continuous states only for explicitly mounted descriptors and clears them on unload", () => {
    const host = new ExtensionCoreHost();
    const clock = new VirtualClock({ targetInstance: "sandbox:import", wallNowMs: () => 1000 });
    const storage = { getEventById: () => undefined, saveTurnDecisionTrace: () => {} };
    const original = new AuthoritativeStateCoordinator(clock, storage).getSnapshot();
    const saved: ReadOnlyCognitiveSnapshot = {
      ...original,
      D2_CONTINUOUS_STATES: {
        values: { focus_load: 0.7, unregistered: 0.9 },
        attributions: { focus_load: { text: "saved note", audienceScope: "only_owner", sourceEventIds: [] } }
      }
    };
    const authority = new AuthoritativeStateCoordinator(clock, {
      ...storage,
      loadCoordinatorState: () => saved
    }, host);
    expect(authority.getSnapshot().D2_CONTINUOUS_STATES).toEqual({ values: {}, attributions: {} });

    host.mountPackage({
      manifest: {
        manifest_version: "2.0.0",
        extension_id: "example.dynamics",
        display_name: "Dynamics",
        author: "example",
        version: "1",
        carrier_kind: "native_code_plugin",
        facets: [cognitionStateDynamicsFacet.id],
        permissions: {
          read_blackboard_domains: [],
          propose_mutation_domains: [],
          max_audience_scope: "only_owner",
          network_access: false
        }
      },
      activate(scope) {
        scope.contributeFacet(cognitionStateDynamicsFacet, {
          descriptors: [
            { id: "focus_load", topology: "bipolar_tanh", baseline: 0, halfLifeMs: 100, wakeupThresholds: [] },
            { id: "fresh_metric", topology: "unipolar_sigmoid", baseline: 0.2, halfLifeMs: 100, wakeupThresholds: [] }
          ]
        });
      }
    });
    const mounted = authority.getSnapshot().D2_CONTINUOUS_STATES;
    expect(mounted.values.focus_load).toBeCloseTo(0.7);
    expect(mounted.values.fresh_metric).toBeCloseTo(0.2);
    expect(mounted.values.unregistered).toBeUndefined();
    expect(mounted.attributions.focus_load).toEqual({ text: "saved note", audienceScope: "only_owner", sourceEventIds: [] });
    host.unmountPackage("example.dynamics");
    expect(authority.getSnapshot().D2_CONTINUOUS_STATES).toEqual({ values: {}, attributions: {} });
  });

  it("enforces VirtualClock live tamper lock, hibernation deduction, and Tier-0 safety guards", () => {
    const t0 = 1_800_000_000_000;
    const liveClock = new VirtualClock({ targetInstance: "live", wallNowMs: () => t0 });
    expect(() => liveClock.advanceBy(60_000)).toThrow(LiveInstanceClockTamperForbiddenError);

    const sandboxClock = new VirtualClock({ targetInstance: "sandbox:fork_01", initialVirtualTsMs: t0 });
    const hib = sandboxClock.recordBootAndDetectHibernation(t0 - 10 * 60_000, t0);
    expect(hib?.gap_ms).toBe(10 * 60_000);
    sandboxClock.advanceBy(30 * 60_000, "active_unattended");
    sandboxClock.advanceBy(20 * 60_000, "hibernation");
    expect(sandboxClock.effectiveElapsedMs(t0)).toBe(30 * 60_000);
    expect(computeSensoryHabituation(1.0, 60_000, 0.35)).toBeCloseTo(Math.exp(-0.35), 10);

    const neutral = new ContinuousStateMetaEngine();
    expect(neutral.evolveTo(1000)).toEqual({});
    expect(neutral.solveNextWakeupMs(1000)).toBeNull();

    const timer = new ContinuousSessionWindowTimer(sandboxClock, {
      thresholdMs: 5 * 3_600_000,
      maxCeilingMs: 3 * 3_600_000
    });
    expect(timer.thresholdMs).toBe(3 * 3_600_000);
    expect(timer.recordInteraction().break_reminder_due).toBe(false);
    for (let i = 0; i < 18; i += 1) {
      sandboxClock.advanceBy(10 * 60_000);
      if (i < 17) expect(timer.recordInteraction().break_reminder_due).toBe(false);
    }
    const reminder = timer.recordInteraction();
    expect(reminder.break_reminder_due).toBe(true);
    expect(reminder.control_signal?.signal_type).toBe("policy_break_reminder");
  });

  it("enforces Abelian commutativity, 5-Domain MVCC, epistemic/pragmatic/taint firewalls,CommonGround, and Blackboard audience damping", async () => {
    expect(accumulateAffectValenceAbelian(accumulateAffectValenceAbelian(0.25, 0.35), -0.18)).toBeCloseTo(
      accumulateAffectValenceAbelian(accumulateAffectValenceAbelian(0.25, -0.18), 0.35),
      12
    );
    expect(accumulateDriveSigmoidAbelian(accumulateDriveSigmoidAbelian(0.4, 0.3), -0.15)).toBeCloseTo(
      accumulateDriveSigmoidAbelian(accumulateDriveSigmoidAbelian(0.4, -0.15), 0.3),
      12
    );

    const t0 = 1_800_000_000_000;
    const clock = new VirtualClock({ targetInstance: "sandbox:mvcc", initialVirtualTsMs: t0 });
    const events = new Map([
      ["evt_owner_1", { event_id: "evt_owner_1", redacted_at_ts_ms: null, principal_trust: "owner_verified", summary_text: "Clean up logs", generation_depth: 0 }],
      ["evt_deep", { event_id: "evt_deep", redacted_at_ts_ms: null, principal_trust: "owner_verified", summary_text: "Depth 3", generation_depth: 3 }],
      ["evt_redacted_1", { event_id: "evt_redacted_1", redacted_at_ts_ms: t0, principal_trust: "owner_verified" }]
    ]);
    const host = new ExtensionCoreHost();
    host.mountPackage({
      manifest: {
        manifest_version: "2.0.0",
        extension_id: "test.valence",
        display_name: "Valence",
        author: "test",
        version: "1",
        carrier_kind: "native_code_plugin",
        facets: [cognitionStateDynamicsFacet.id],
        permissions: { read_blackboard_domains: [], propose_mutation_domains: [], max_audience_scope: "only_owner", network_access: false }
      },
      activate(scope) {
        scope.contributeFacet(cognitionStateDynamicsFacet, {
          descriptors: [{ id: "cognitive_focus", topology: "bipolar_tanh", baseline: 0, halfLifeMs: 1_800_000, wakeupThresholds: [] }]
        });
      }
    });
    const savedProjections: Array<Record<string, unknown>> = [];
    const coordinator = new AuthoritativeStateCoordinator(clock, {
      getEventById: (id) => events.get(id),
      applyMemoryProjection: (m) => savedProjections.push(m),
      saveTurnDecisionTrace: () => {}
    }, host);

    coordinator.submitProposal({
      proposal_id: "prop_d1_1",
      domain: "D1_WORKING_TURN",
      base_rev: 0,
      payload: { append_turn: { role: "assistant", text: "12🎬456789012", event_id: "evt_owner_1" } }
    });
    coordinator.submitProposal({
      proposal_id: "prop_d1_barge",
      domain: "D1_WORKING_TURN",
      base_rev: 1,
      payload: { is_barge_in: true, spoken_char_offset: 7 }
    });
    expect(coordinator.getSnapshot().D1_WORKING_TURN.recent_turns[0]?.text).toBe("12🎬4567");
    expect(coordinator.getSnapshot().D1_WORKING_TURN.unsaid_remainder).toBe("89012");

    expect(coordinator.submitProposal({
      proposal_id: "prop_playful",
      domain: "D3_MEMORY_PROJECTION",
      base_rev: 0,
      interaction_frame: "playful_banter",
      memory_tier: "semantic_fact",
      epistemic_type: "observed_firsthand",
      source_event_ids: ["evt_owner_1"],
      payload: { content_text: "Playful joke" }
    })).toMatchObject({ accepted: false, reason: "PRAGMATIC_FRAME_FIREWALL_BLOCKED_FACT" });

    expect(coordinator.submitProposal({
      proposal_id: "prop_redacted",
      domain: "D3_MEMORY_PROJECTION",
      base_rev: 0,
      memory_tier: "episodic_experience",
      epistemic_type: "observed_firsthand",
      source_event_ids: ["evt_redacted_1"],
      payload: { content_text: "Forgotten content" }
    })).toMatchObject({ accepted: false, reason: "SOURCE_EVENT_REDACTED_OR_MISSING" });

    expect(coordinator.canAutoInvokeSideEffectTool("untrusted_external")).toBe(false);

    // CommonGround state machine: proposed_presented -> mutually_grounded only on owner adoption
    coordinator.submitProposal({
      proposal_id: "prop_cg_1",
      domain: "D3_MEMORY_PROJECTION",
      base_rev: 0,
      memory_tier: "relational_tacit",
      source_event_ids: ["evt_owner_1"],
      payload: { content_text: "Option A presented" }
    });
    expect(savedProjections[0]?.grounding_status).toBe("proposed_presented");
    coordinator.submitProposal({
      proposal_id: "prop_cg_2",
      domain: "D3_MEMORY_PROJECTION",
      base_rev: 1,
      memory_tier: "relational_tacit",
      source_event_ids: ["evt_owner_1"],
      payload: { content_text: "Option A adopted", owner_adoption_evidence_event_id: "evt_owner_1" }
    });
    expect(savedProjections[1]?.grounding_status).toBe("mutually_grounded");

    coordinator.submitProposal({
      proposal_id: "prop_affect",
      domain: "D2_CONTINUOUS_STATES",
      base_rev: 0,
      payload: {
        impulses: { cognitive_focus: 0.45 },
        attributions: { cognitive_focus: { text: "Owner shared a private secret", audienceScope: "only_owner", sourceEventIds: [] } }
      }
    });
    const compiler = new BlackboardCompiler(clock, { listEvents: () => [] });
    const publicBoard = await compiler.compile(
      coordinator.getSnapshot(),
      {
        max_total_tokens: 2200,
        tier0_safety_invariants: "Safety Locked",
        narrative_self_text: "<!-- visibility_scope: only_owner -->\nSecret note.\n\n<!-- visibility_scope: public_all -->\nPublic bio."
      },
      "public_all"
    );
    expect(publicBoard.social_mask_active).toBe(true);
    expect(publicBoard.compiled_prompt_text).not.toContain("Secret note");
    expect(publicBoard.compiled_prompt_text).not.toContain("Owner shared a private secret");

    // Policy gate + W2 Agency + W3 Sleep consolidation + ComputeQoSRouter
    const policy = new ThreeDimensionalPolicyEngine();
    expect(policy.evaluate("owner_verified", "only_owner", "low_read_and_scoped_write")).toBe("ALLOW");
    expect(policy.evaluate("owner_verified", "only_owner", "high_side_effect_privileged")).toBe("REQUIRE_OWNER_CONFIRM");
    expect(policy.evaluate("owner_verified", "only_owner", "low_read_and_scoped_write", "untrusted_external")).toBe("DENY");

    const w2 = new W2AgencyTaskWorker(coordinator, policy, clock, host);
    w2.startTask({
      task_id: "task_1",
      goal: "Scan logs",
      source_event_id: "evt_owner_1",
      principal: "owner_verified",
      audience_scope: "only_owner",
      capability_risk: "low_read_and_scoped_write",
      steps: [{ step_title: "Scan" }, { step_title: "Archive" }]
    });
    w2.advanceStep("task_1", "Scanned 120 files");
    host.mountPackage({
      manifest: {
        manifest_version: "2.0.0",
        extension_id: "test.planning",
        display_name: "Planning",
        version: "1",
        author: "test",
        carrier_kind: "native_code_plugin",
        facets: [cognitionContextContributorFacet.id],
        permissions: { read_blackboard_domains: ["D4_COMMITMENTS_TASKS"], propose_mutation_domains: [], max_audience_scope: "only_owner", network_access: false }
      },
      activate(scope) {
        scope.contributeFacet(cognitionContextContributorFacet, {
          contributeToBlackboard(snapshot: ReadableCognitiveSnapshot) {
            const task = snapshot.D4_COMMITMENTS_TASKS?.active_tasks.task_1;
            return task ? { slot_id: "progress", text: `Current step: ${task.current_step}` } : null;
          }
        });
      }
    });
    expect(await w2.collectPlanningContext("task_1")).toEqual([{ slot_id: "progress", text: "Current step: 1" }]);
    expect("completed_episode_summary" in w2.advanceStep("task_1", "Archived")).toBe(true);

    const w3 = new W3SleepReflectionWorker(coordinator, { listEvents: () => [...events.values()] }, clock);
    expect(w3.runSleepMemoryConsolidation()).toBe(1);

    const router = new ComputeQoSRouter({
      W1_fast_dialogue: { primary_model_id: "sonnet", fallback_model_id: "haiku" },
      W2_agency_planner: { primary_model_id: "opus", fallback_model_id: "sonnet" },
      W3_background_consolidation: { primary_model_id: "pro", fallback_model_id: "flash" },
      W4_multimodal: { primary_model_id: "vision-pro", fallback_model_id: "vision-flash" },
      L0_policy_guard: { primary_model_id: "l0-guard", fallback_model_id: "l0-guard" }
    });
    expect(router.routeForRegion("W1_fast_dialogue", 0.04, 0.8).status).toBe("BUDGET_FUSE_TRIPPED");
    expect(router.routeForRegion("L0_policy_guard", 0.04, 0.8).status).toBe("READY");
    expect(router.routeForRegion("W1_fast_dialogue", 0.18, 0.8)).toMatchObject({ throttled_fallback: true, selected_model_id: "haiku" });
  });

  it("supports SessionGraphEngine fork/rewind/preemption and routes CognitionCore reviseBelief + consolidation through mounted memory providers", async () => {
    const clock = new VirtualClock({ targetInstance: "sandbox:session_dag", initialVirtualTsMs: 10_000 });
    const dag = new SessionGraphEngine(clock);
    const root = dag.createSession({ sessionId: "sess_main", title: "Main Engineering" });
    expect(root.headCheckpointId).toBeNull();

    const cp0 = dag.appendTurnCheckpoint({ sessionId: "sess_main", stateRev: 1, userText: "Inspect schema", assistantText: "Schema clean" });
    clock.advanceBy(1_000);
    const cp1 = dag.appendTurnCheckpoint({ sessionId: "sess_main", stateRev: 2, userText: "Drop legacy table", assistantText: "Dropped" });
    expect(dag.getCheckpointLineage("sess_main").map((c) => c.checkpointId)).toEqual([cp0.checkpointId, cp1.checkpointId]);

    // Fork from cp0 before legacy table was dropped
    const forked = dag.forkSession({ sourceSessionId: "sess_main", fromCheckpointId: cp0.checkpointId, newSessionId: "sess_alt" });
    expect(forked.headCheckpointId).toBe(cp0.checkpointId);
    const cpAlt = dag.appendTurnCheckpoint({ sessionId: "sess_alt", stateRev: 3, userText: "Keep legacy table as view" });
    expect(dag.getCheckpointLineage("sess_alt").map((c) => c.checkpointId)).toEqual([cp0.checkpointId, cpAlt.checkpointId]);

    // Rewind main back to cp0
    expect(dag.rewindSession("sess_main", cp0.checkpointId).headCheckpointId).toBe(cp0.checkpointId);

    // Preemption stack
    dag.pushPreemptingGoal({ sessionId: "sess_main", preemptedGoalSummary: "Refactor storage layer", reason: "Urgent production alert" });
    expect(dag.peekPreemptedGoals("sess_main")).toHaveLength(1);
    const popped = dag.popResumedGoal("sess_main");
    expect(popped?.goalSummary).toBe("Refactor storage layer");
    expect(dag.peekPreemptedGoals("sess_main")).toHaveLength(0);

    // Multi-provider CognitionCore belief revision & consolidation
    const host = new ExtensionCoreHost();
    const externalStore = new Map<string, { memoryId: string; content: string; memoryTier: "episodic_trace" | "semantic_fact"; audienceScope: "only_owner"; createdAtMs: number; validityStatus: "active" | "refuted_invalidated"; basedOnMemoryIds?: string[] }>([
      ["ext_ep_1", { memoryId: "ext_ep_1", content: "Deploy succeeded with canary=true", memoryTier: "episodic_trace", audienceScope: "only_owner", createdAtMs: 10_000, validityStatus: "active" }],
      ["ext_derived_1", { memoryId: "ext_derived_1", content: "Canary is safe on cluster A", memoryTier: "semantic_fact", audienceScope: "only_owner", createdAtMs: 10_100, validityStatus: "active", basedOnMemoryIds: ["ext_ep_1"] }]
    ]);

    host.mountPackage({
      manifest: {
        manifest_version: "2.0.0",
        extension_id: "ext.memory_plugin",
        display_name: "External Memory",
        version: "1.0.0",
        author: "test",
        carrier_kind: "native_code_plugin",
        facets: [cognitionMemoryProviderFacet.id, cognitionConsolidationStrategyFacet.id],
        permissions: {
          read_blackboard_domains: ["D3_MEMORY_PROJECTION"],
          propose_mutation_domains: ["D3_MEMORY_PROJECTION"],
          max_audience_scope: "only_owner",
          network_access: false
        }
      },
      activate(scope) {
        scope.contributeFacet(cognitionMemoryProviderFacet, {
          priority: 10,
          retrieve: () => [...externalStore.values()].filter((r) => r.validityStatus === "active"),
          store: (rec) => {
            externalStore.set(rec.memoryId, {
              memoryId: rec.memoryId,
              content: rec.content,
              memoryTier: rec.memoryTier === "episodic_trace" ? "episodic_trace" : "semantic_fact",
              audienceScope: "only_owner",
              createdAtMs: rec.createdAtMs,
              validityStatus: "active",
              ...(rec.basedOnMemoryIds ? { basedOnMemoryIds: [...rec.basedOnMemoryIds] } : {})
            });
          },
          revise: (input) => {
            const invalidated: string[] = [];
            const target = externalStore.get(input.targetMemoryId);
            if (target) {
              target.validityStatus = "refuted_invalidated";
              invalidated.push(target.memoryId);
              for (const rec of externalStore.values()) {
                if (rec.basedOnMemoryIds?.includes(target.memoryId)) {
                  rec.validityStatus = "refuted_invalidated";
                  invalidated.push(rec.memoryId);
                }
              }
            }
            return { updatedTarget: Boolean(target), invalidatedMemoryIds: invalidated };
          }
        });
        scope.contributeFacet(cognitionConsolidationStrategyFacet, {
          consolidate: ({ episodes }) =>
            episodes.length > 0
              ? [{ content: "Always enable canary on deploy", supportingMemoryIds: episodes.map((e) => e.memoryId) }]
              : []
        });
      }
    });

    const core = new CognitionCore({
      clock,
      host,
      storage: {
        getEventById: (id) => ({ event_id: id, redacted_at_ts_ms: null, principal_trust: "owner_verified" }),
        saveTurnDecisionTrace: () => {}
      }
    });

    const consolidated = await core.runConsolidationCycle();
    expect(consolidated).toHaveLength(1);
    expect(consolidated[0]?.content).toBe("Always enable canary on deploy");

    // Start a task depending on ext_derived_1
    core.taskWorker.startTask({
      task_id: "task_canary_rollout",
      goal: "Roll out canary to cluster A",
      source_event_id: "evt_1",
      principal: "owner_verified",
      audience_scope: "only_owner",
      capability_risk: "low_read_and_scoped_write",
      based_on_memory_ids: ["ext_derived_1"],
      steps: [{ step_title: "Rollout" }]
    });
    core.taskWorker.startTask({
      task_id: "task_independent_rollout",
      goal: "Roll out on a separate cluster",
      source_event_id: "evt_1",
      principal: "owner_verified",
      audience_scope: "only_owner",
      capability_risk: "low_read_and_scoped_write",
      based_on_memory_ids: ["ext_unconfirmed"],
      steps: [{ step_title: "Rollout" }]
    });

    const revOutcome = core.reviseBelief({
      target_memory_id: "ext_ep_1",
      relation: "contradicts",
      reason: "Canary failed healthcheck",
      source_event_ids: ["evt_2"],
      extra_invalidated_memory_ids: ["ext_unconfirmed"]
    });
    expect(revOutcome.accepted).toBe(true);
    expect(revOutcome.invalidated_memory_ids).toEqual(expect.arrayContaining(["ext_ep_1", "ext_derived_1"]));
    expect(revOutcome.invalidated_memory_ids).not.toContain("ext_unconfirmed");
    expect(revOutcome.paused_task_ids).toEqual(["task_canary_rollout"]);
    expect(core.getSnapshot().D4_COMMITMENTS_TASKS.active_tasks.task_independent_rollout?.status).toBe("running");
  });
});
