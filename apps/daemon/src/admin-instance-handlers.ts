import { join } from "node:path";
import { projectContinuousState } from "./state-observation.js";
import type { InteractionOpportunityPool } from "@kernelbrand/expression-core";
import type { KernelBrandDaemonRuntime } from "./daemon-runtime.js";
import type { SensoryCoverageUpdate } from "@kernelbrand/perception-core";
import { type BlackboardPolicy } from "@kernelbrand/cognition-core";
import { decodeProfileCard } from "./asset-bundler.js";
import { projectCharacterIdentitySegments, selectLorebookEntries, simulateLorebookEntries } from "@kernelbrand/sdk/character-card";
import { extractGistCardsBeforeUnmount, HardForgetEngine, InstanceConsoleStudioConfigSchema, prepareKnowledgeLibrary, readConsoleStudioConfig } from "@kernelbrand/storage";
import { knowledgeAdmin } from "./knowledge-admin.js";
import { channelDirectory } from "./channel-directory.js";
import { type DaemonAdminHandlers, REGIONS, isRecord, bodyOf, strings, finite, rows, selected, selectKnowledgeTarget, targetMode, readRedactionLedgerCount } from "./admin-handler-context.js";

export interface InstanceAdminResources {
  opportunities: Readonly<Record<"live" | "sandbox", InteractionOpportunityPool>>;
}

export function createInstanceAdminHandlers({ opportunities }: InstanceAdminResources): DaemonAdminHandlers {
  function memoryTarget(runtime: KernelBrandDaemonRuntime, target: Parameters<typeof selected>[1]) {
    const backend = selected(runtime, target);
    return { ...backend, engine: backend.target === "live" ? runtime.hardForgetEngine : new HardForgetEngine(backend.storage.sqlite) };
  }

  return {
    "blackboard.compilePreview": async (runtime, request, context) => {
      const body = bodyOf(request.body);
      const backend = selected(runtime, context.target_instance);
      const audience = body.audience_scope === "only_owner" ? "only_owner" : "public_all";
      const requestPreview = await runtime.previewChannelRequest(
        {
          text: typeof body.text === "string" ? body.text : "",
          principalId: "owner:local",
          audience_scope: audience,
          venue_type: audience === "only_owner" ? "private_1on1" : "public_livestream",
          mode: targetMode(context.target_instance)
        },
        readConsoleStudioConfig(runtime.instanceDir)
      );
      const source = isRecord(body.policy) ? body.policy : body;
      const policy: BlackboardPolicy = {
        max_total_tokens: finite(source.max_total_tokens, 2_200),
        tier0_safety_invariants: String(source.tier0_safety_invariants ?? ""),
        ...(isRecord(source.slots) ? { slots: source.slots as BlackboardPolicy["slots"] } : {}),
        ...(typeof source.memory_projection_text === "string"
          ? { memory_projection_text: source.memory_projection_text }
          : {}),
        ...(typeof source.narrative_self_text === "string"
          ? { narrative_self_text: source.narrative_self_text }
          : {})
      };
      const snapshot = await backend.compiler.compile(backend.coordinator.getSnapshot(), policy, audience);
      return { ...snapshot, ...requestPreview, compiled_prompt_text: requestPreview.promptText };
    },
    "channels.topology": (runtime, _request, context) => {
      const { agent } = selected(runtime, context.target_instance);
      return {
        ...channelDirectory(runtime, context.target_instance),
        sensory_coverage: agent.sensoryCoverage.list()
      };
    },
    "channels.thalamicGate": (runtime, request, context) => {
      const sandbox = context.target_instance !== "live";
      const debounce = sandbox ? "sandboxDebounceWindowMs" : "debounceWindowMs";
      const pool = opportunities[targetMode(context.target_instance)];
      const coverage = selected(runtime, context.target_instance).agent.sensoryCoverage;
      const body = bodyOf(request.body);
      if (request.method !== "GET") {
        if (body.debounce_window_ms !== undefined) {
          runtime.mutableState[debounce] = Math.max(0, finite(body.debounce_window_ms, 1_200));
        }
        if (isRecord(body.opportunity)) pool.add(body.opportunity as never);
        if (typeof body.opportunity_id === "string" && typeof body.lifecycle === "string") {
          pool.transition(body.opportunity_id, body.lifecycle as never);
        }
        if (isRecord(body.sensory_coverage)) {
          coverage.upsert(body.sensory_coverage as unknown as SensoryCoverageUpdate);
        }
      }
      return {
        debounce_window_ms: runtime.mutableState[debounce],
        opportunity_pool: pool.list(),
        sensory_coverage: coverage.list()
      };
    },
    "instance.distill": async (runtime, request, context) => {
      await runtime.refreshCapabilities();
      const body = bodyOf(request.body);
      const result = await decodeProfileCard(
        selected(runtime, context.target_instance).extensions,
        body.asset ?? body.card ?? body,
        typeof body.format === "string" ? body.format : undefined,
        typeof body.provider === "string" ? body.provider : undefined
      );
      return result.distilled;
    },
    "instance.referenceBooks.simulate": (runtime, request) => {
      const body = bodyOf(request.body);
      const utterance = String(body.utterance ?? "");
      if (Array.isArray(body.entries) && body.referenceBooks === undefined) {
        return { activated_entries: simulateLorebookEntries(body.entries, utterance) };
      }
      const studio = readConsoleStudioConfig(runtime.instanceDir).agentStudio;
      const draft = InstanceConsoleStudioConfigSchema.shape.agentStudio.shape.referenceBooks.safeParse(
        body.referenceBooks ?? studio.referenceBooks
      );
      if (!draft.success) return { status: 400, body: { error: "INVALID_REFERENCE_BOOK", issues: draft.error.issues } };
      const card = studio.currentCharacterCard;
      const activated = selectLorebookEntries({
        card,
        referenceBooks: draft.data,
        messages: [{ role: "user", text: utterance }]
      }, card ? projectCharacterIdentitySegments(card) : []);
      return { activated_entries: activated.map(({ id, text, priority, matchedKey, depth, position, role, ignoreOnMaxContext }) => ({
        id, content: text, priority, matched_key: matchedKey, depth, position, role, ignore_on_max_context: ignoreOnMaxContext
      })) };
    },
    "instance.continuousState": async (runtime, request, context) => {
      const body = bodyOf(request.body);
      const backend = selected(runtime, context.target_instance);
      let mutation: unknown;
      if (request.method === "PATCH" && context.target_instance !== "live") {
        const snapshot = backend.coordinator.getSnapshot();
        mutation = backend.coordinator.submitProposal({
          proposal_id: `admin:state:${backend.clock.nowMs()}`,
          domain: "D2_CONTINUOUS_STATES",
          base_rev: snapshot.domain_revs.D2_CONTINUOUS_STATES,
          payload: bodyOf(body.impulse ?? body)
        });
      } else if (request.method === "PATCH" && Array.isArray(body.schedule_anchors)) {
        runtime.mutableState.scheduleAnchors = body.schedule_anchors.filter(isRecord).map((item) => ({
          hour: Math.max(0, Math.min(23, finite(item.hour, 0))),
          energy: Math.max(0, Math.min(1, finite(item.energy, 1)))
        }));
      }
      const snapshot = backend.coordinator.getSnapshot();
      const scheduleAnchors = runtime.mutableState.scheduleAnchors;
      const { samples } = await projectContinuousState(backend.extensions, snapshot.D2_CONTINUOUS_STATES.values, scheduleAnchors);
      return {
        current: snapshot.D2_CONTINUOUS_STATES.values,
        samples,
        schedule_anchors: scheduleAnchors,
        mutation
      };
    },
    "memory.lineage": async (runtime, _request, context) => {
      const storage = selected(runtime, context.target_instance).storage;
      const memories = rows(storage, "SELECT * FROM memories ORDER BY created_virtual_ts DESC");
      const events = rows(storage, "SELECT * FROM event_log ORDER BY event_seq DESC");
      return {
        nodes: [
          ...memories.map((node) => ({ node_type: "memory", ...node })),
          ...events.map((node) => ({ node_type: "event", ...node }))
        ],
        edges: rows(storage, "SELECT * FROM memory_lineage_edges ORDER BY child_memory_id, parent_id"),
        redaction_ledger_count:
          context.target_instance === "live" ? await readRedactionLedgerCount(runtime.instanceDir) : 0
      };
    },
    "memory.hardForget": async (runtime, request, context) => {
      const body = bodyOf(request.body);
      const backend = memoryTarget(runtime, context.target_instance);
      const now = backend.clock.nowMs();
      const result = await backend.engine.execute({
        target_event_ids: strings(body.target_event_ids),
        target_memory_ids: strings(body.target_memory_ids),
        virtualTsMs: now,
        redactedAtTsMs: now,
        ...(context.target_instance === "live" ? { instanceDirPath: runtime.instanceDir } : {})
      });
      runtime.modelRequests[targetMode(context.target_instance)].clear();
      backend.coordinator.restoreCheckpoint();
      return result;
    },
    "memory.restrictedGuard": async (runtime, request, context) => {
      const body = bodyOf(request.body);
      const backend = memoryTarget(runtime, context.target_instance);
      const now = backend.clock.nowMs();
      const result = await backend.engine.executeRestrictedTopicGuard({
        topic_description: String(body.policy_description ?? body.topic_description ?? ""),
        target_event_ids: strings(body.target_event_ids),
        target_memory_ids: strings(body.target_memory_ids),
        virtualTsMs: now,
        redactedAtTsMs: now,
        created_virtual_ts: now,
        ...(context.target_instance === "live" ? { instanceDirPath: runtime.instanceDir } : {})
      });
      runtime.modelRequests[targetMode(context.target_instance)].clear();
      backend.coordinator.restoreCheckpoint();
      return result;
    },
    "memory.knowledge.unmountGist": (runtime, request, context) => {
      const body = bodyOf(request.body);
      const { storage, clock, coordinator } = selectKnowledgeTarget(runtime, context.target_instance);
      if (!storage) return { status: 404, body: { error: "沙盒不存在" } };
      prepareKnowledgeLibrary(storage);
      const cards = extractGistCardsBeforeUnmount(
        storage,
        String(body.collection_id ?? ""),
        clock.nowMs(),
        coordinator.getSnapshot().state_rev
      );
      return {
        gist_cards: cards.map((card) => ({
          gist_id: card.memory_id,
          summary_under_150_chars: [...card.content_text].slice(0, 149).join("")
        }))
      };
    },
    "memory.relationship.releaseKnot": (runtime, request, context) => {
      const body = bodyOf(request.body);
      const coordinator = selected(runtime, context.target_instance).coordinator;
      const before = coordinator.getSnapshot();
      const tensionId =
        typeof body.tension_id === "string"
          ? body.tension_id
          : before.D5_IDENTITY_NARRATIVE.active_tensions.find((item) => !item.resolved)?.id;
      const released = tensionId ? coordinator.releaseTensionByOwnerSovereignty(tensionId) : false;
      const snapshot = coordinator.getSnapshot();
      const audit = coordinator.submitProposal({
        proposal_id: `one_click_release_knot:${Date.now()}`,
        domain: "D5_IDENTITY_NARRATIVE",
        base_rev: snapshot.domain_revs.D5_IDENTITY_NARRATIVE,
        payload: { operation: "one_click_release_knot", tension_id: tensionId ?? null }
      });
      return { released, tension_id: tensionId ?? null, audit };
    },
    "models.routing": async (runtime, request, context) => {
      const body = bodyOf(request.body);
      const backend = selected(runtime, context.target_instance);
      const values = backend.coordinator.getSnapshot().D2_CONTINUOUS_STATES.values;
      const observation = await projectContinuousState(backend.extensions, values, runtime.mutableState.scheduleAnchors);
      const budgetRatio = finite(body.budget_ratio ?? body.compute_energy, observation.computeEnergy ?? 1);
      const headroomRatio = finite(body.headroom_ratio ?? body.schedule_energy, observation.scheduleEnergy ?? 1);
      return {
        regions: REGIONS.map((region) => {
          const r = runtime.computeRouter.routeForRegion(region, budgetRatio, headroomRatio);
          return {
            region,
            config: runtime.computeRouter.getRegionConfig(region),
            route: { ...r, throttled_downgraded: r.throttled_fallback }
          };
        }),
        style_consistency: runtime.computeRouter.evaluateStyleConsistency(
          strings(body.baseline_samples),
          strings(body.candidate_samples)
        )
      };
    },
    "knowledge.library": knowledgeAdmin
  };
}
