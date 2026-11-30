import { abortable } from "@kernelbrand/agent-core/kernel";
import {
  sortFacetsByPriority,
  type DynamicContractSnapshot,
  type ExtensionCoreHost,
  type ExtensionHostView
} from "@kernelbrand/extension-core";
import type {
  AgentStepManifest,
  AudienceScope,
  CognitionMemoryProvider,
  CognitionMemoryRecord,
  CognitionMemoryRevisionInput,
  CognitionMemoryRevisionOutcome
} from "@kernelbrand/protocol";
import { SessionGraphEngine, type SessionGraphStoragePort } from "../kernel/session-dag.js";
import { VirtualClock, type IVirtualClock } from "../kernel/virtual-clock.js";
import { BlackboardCompiler, type BlackboardEventStorage, type BlackboardPolicy, type CompiledBlackboard } from "./blackboard-compiler.js";
import { CapabilityPolicyGate } from "./capability-gate.js";
import {
  AuthoritativeStateCoordinator,
  type BeliefRevisionRequest,
  type BeliefRevisionResult,
  type CoordinatorStorageMutator,
  type ReadOnlyCognitiveSnapshot,
  type SerializableTransactionOptions,
  type SerializableTransactionResult,
  type StateMutationProposal,
  type StateMutationResult,
  type StateTransactionBundle,
  type StateTransactionBundleResult
} from "./cognitive-coordinator.js";
import { cognitionMemoryProviderFacet } from "./facets.js";
import { InMemoryCognitiveMemoryProvider } from "./memory-provider.js";
import { AgencyTaskWorker, SleepConsolidationWorker, type MilestoneThresholdRule, type ReadOnlyCognitiveEventView } from "./worker-loops.js";

const MEMORY_PROVIDER_REVISION_TIMEOUT_MS = 5_000;

export interface CognitionCoreOptions {
  readonly clock?: IVirtualClock;
  readonly host?: ExtensionHostView;
  readonly storage?: CoordinatorStorageMutator;
  readonly sessionStorage?: SessionGraphStoragePort;
  readonly eventStorage?: BlackboardEventStorage & ReadOnlyCognitiveEventView;
  readonly nonLiteralFrames?: Iterable<string>;
  readonly milestoneRules?: readonly MilestoneThresholdRule[];
}

/**
 * Cohesive CognitionCore uniting lifecycle, SessionGraphEngine (`fork`/`rewind`/`resume` + preemption stack),
 * dynamic `cognition_protocol` / `cognition.state_domain@1` state slots, authoritative cross-domain atomic
 * transactions, multi-provider epistemic belief revision (`cognition.memory_provider@1`), monotonic capability
 * policy gating, crash-recovery task reconciliation, and blackboard compilation.
 * Contains zero hardcoded AI companion personality or milestone presets.
 */
export class CognitionCore {
  readonly clock: IVirtualClock;
  readonly host?: ExtensionHostView;
  readonly defaultMemory: InMemoryCognitiveMemoryProvider;
  readonly sessionGraph: SessionGraphEngine;
  readonly policyGate: CapabilityPolicyGate;
  readonly coordinator: AuthoritativeStateCoordinator;
  readonly blackboard: BlackboardCompiler;
  readonly taskWorker: AgencyTaskWorker;
  readonly sleepWorker: SleepConsolidationWorker;

  private active = true;
  private unsubscribeHost?: () => void;

  constructor(options: CognitionCoreOptions = {}) {
    this.clock = options.clock ?? new VirtualClock({ targetInstance: "sandbox:cognition-core", initialVirtualTsMs: 0 });
    this.host = options.host;
    this.defaultMemory = new InMemoryCognitiveMemoryProvider();
    this.sessionGraph = new SessionGraphEngine(this.clock, options.sessionStorage);
    this.policyGate = new CapabilityPolicyGate(options.host);
    const defaultStorage: CoordinatorStorageMutator = options.storage ?? {
      getEventById: () => undefined,
      saveTurnDecisionTrace: () => {}
    };
    this.coordinator = new AuthoritativeStateCoordinator(this.clock, defaultStorage, options.host, {
      nonLiteralFrames: options.nonLiteralFrames
    });
    const eventView = options.eventStorage ?? { listEvents: () => [] };
    this.blackboard = new BlackboardCompiler(this.clock, eventView);
    this.taskWorker = new AgencyTaskWorker(this.coordinator, this.policyGate, this.clock, options.host);
    this.sleepWorker = new SleepConsolidationWorker(
      this.coordinator,
      eventView,
      this.clock,
      options.host,
      options.milestoneRules ?? []
    );

    const reconciled = this.coordinator.reconcileInterruptedWorkOnRestore();
    if (reconciled.length > 0) {
      this.taskWorker.hydrateFromCoordinator();
    }

    const maybeCoreHost = options.host as Partial<ExtensionCoreHost> | undefined;
    if (typeof maybeCoreHost?.onDidChange === "function") {
      this.unsubscribeHost = maybeCoreHost.onDidChange(() => {
        this.coordinator.synchronizeCustomDomains();
      });
    }
  }

  get isActive(): boolean {
    return this.active;
  }

  start(): void {
    this.active = true;
  }

  stop(): void {
    this.active = false;
  }

  dispose(): void {
    this.active = false;
    this.unsubscribeHost?.();
    this.unsubscribeHost = undefined;
  }

  restoreAndReconcile(): readonly string[] {
    this.coordinator.restoreCheckpoint();
    const reconciled = this.coordinator.reconcileInterruptedWorkOnRestore();
    this.taskWorker.hydrateFromCoordinator();
    if (reconciled.length > 0) {
      return reconciled;
    }
    return Object.entries(this.getSnapshot().D4_COMMITMENTS_TASKS.active_tasks)
      .filter(([, task]) => task.status === "interrupted_recoverable")
      .map(([taskId]) => taskId);
  }

  getSnapshot(): ReadOnlyCognitiveSnapshot {
    return this.coordinator.getSnapshot();
  }

  listDynamicProtocols(): readonly DynamicContractSnapshot[] {
    return this.host?.listDynamicContracts("cognition_protocol") ?? [];
  }

  submitProposal(proposal: StateMutationProposal): StateMutationResult {
    if (!this.active) throw new Error("CognitionCore is stopped");
    return this.coordinator.submitProposal(proposal);
  }

  submitTransaction(bundle: StateTransactionBundle): StateTransactionBundleResult {
    if (!this.active) throw new Error("CognitionCore is stopped");
    return this.coordinator.submitTransactionBundle(bundle);
  }

  runSerializableTransaction(
    txPrefix: string,
    buildProposals: (snapshot: ReadOnlyCognitiveSnapshot, attempt: number) => readonly StateMutationProposal[],
    options?: SerializableTransactionOptions
  ): SerializableTransactionResult {
    if (!this.active) throw new Error("CognitionCore is stopped");
    return this.coordinator.runSerializableTransaction(txPrefix, buildProposals, options);
  }

  private buildRevisionInput(request: BeliefRevisionRequest): CognitionMemoryRevisionInput {
    const nowMs = this.clock.nowMs();
    return {
      targetMemoryId: request.target_memory_id,
      relation: request.relation,
      revisedAtMs: nowMs,
      ...(request.reason ? { reason: request.reason } : {}),
      ...(request.replacement_memory
        ? {
            replacementRecord: {
              memoryId: request.replacement_memory.memoryId,
              content: request.replacement_memory.content,
              memoryTier: request.replacement_memory.memoryTier,
              audienceScope: request.replacement_memory.audienceScope,
              createdAtMs: nowMs,
              validityStatus: "active",
              ...(request.relation === "supersedes"
                ? { supersedesMemoryId: request.target_memory_id }
                : { contradictsMemoryId: request.target_memory_id }),
              ...(request.source_event_ids ? { sourceEventIds: request.source_event_ids } : {}),
              ...(request.taint_level ? { taintLevel: request.taint_level } : {})
            }
          }
        : {})
    };
  }

  private completeBeliefRevision(
    request: BeliefRevisionRequest,
    input: CognitionMemoryRevisionInput,
    outcomes: readonly (CognitionMemoryRevisionOutcome | undefined)[],
    signal?: AbortSignal
  ): BeliefRevisionResult {
    signal?.throwIfAborted();
    const containsTarget = this.defaultMemory.getById(input.targetMemoryId) !== undefined;
    const result = this.coordinator.reviseMemoryBelief(request, {
      outcomes,
      defaultProvider: {
        containsTarget,
        // A target resolved in another store can invalidate local dependents.
        // The replacement belongs to a store holding the target.
        revise: () => this.defaultMemory.revise(
          containsTarget ? input : { ...input, replacementRecord: undefined },
          signal
        )
      }
    });
    if (result.accepted && result.paused_task_ids.length > 0) {
      this.taskWorker.abortOnPremiseInvalidation(result.paused_task_ids, request.reason);
    }
    return result;
  }

  /**
   * Synchronous belief revision across `defaultMemory` plus any synchronous mounted
   * `cognition.memory_provider@1` facets, cascading stale-premise invalidation into D4 tasks & D5 approvals.
   */
  reviseBelief(request: BeliefRevisionRequest): BeliefRevisionResult {
    if (!this.active) throw new Error("CognitionCore is stopped");
    const revInput = this.buildRevisionInput(request);
    const host = this.host;
    const mountedEntries = host ? sortFacetsByPriority(host.listFacets(cognitionMemoryProviderFacet)) : [];
    const outcomes = mountedEntries.map((entry) => {
      if (!host?.allowsProposeDomain(entry.packageId, "D3_MEMORY_PROJECTION")) return undefined;
      return host.invokeFacet(entry, (provider) => {
        const outcome = provider.revise?.(revInput);
        if (outcome && "then" in outcome) {
          // The synchronous path cannot use a result that arrives later.
          void Promise.resolve(outcome).catch(() => undefined);
          return undefined;
        }
        return outcome;
      });
    });
    return this.completeBeliefRevision(request, revInput, outcomes);
  }

  /**
   * Async belief revision supporting remote/async `cognition.memory_provider@1` plugins (e.g. vector DBs, SQLite).
   */
  async reviseBeliefAsync(request: BeliefRevisionRequest, signal?: AbortSignal): Promise<BeliefRevisionResult> {
    if (!this.active) throw new Error("CognitionCore is stopped");
    const revInput = this.buildRevisionInput(request);
    const host = this.host;
    const mountedEntries = host ? sortFacetsByPriority(host.listFacets(cognitionMemoryProviderFacet)) : [];
    const outcomes: Array<CognitionMemoryRevisionOutcome | undefined> = [];
    for (const entry of mountedEntries) {
      signal?.throwIfAborted();
      if (!host?.allowsProposeDomain(entry.packageId, "D3_MEMORY_PROJECTION") || !entry.implementation.revise) {
        outcomes.push(undefined);
        continue;
      }

      const deadline = new AbortController();
      const timer = setTimeout(() => {
        deadline.abort(new DOMException("Memory revision provider timed out", "TimeoutError"));
      }, MEMORY_PROVIDER_REVISION_TIMEOUT_MS);
      const providerSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
      try {
        const outcome = await abortable(
          () => host.invokeFacetAsync(entry, async (provider) => {
            try {
              return await provider.revise?.(revInput, providerSignal);
            } catch (error) {
              if (providerSignal.aborted && error === providerSignal.reason) return undefined;
              throw error;
            }
          }),
          providerSignal
        );
        outcomes.push(outcome);
      } catch (error) {
        signal?.throwIfAborted();
        if (!deadline.signal.aborted) throw error;
        outcomes.push(undefined);
      } finally {
        clearTimeout(timer);
      }
    }
    return this.completeBeliefRevision(request, revInput, outcomes, signal);
  }

  /**
   * Runs sleep consolidation across all mounted `cognition.memory_provider@1` facets (falling back to `defaultMemory`
   * when no external memory provider is mounted or in addition to `defaultMemory` if it holds records).
   */
  async runConsolidationCycle(signal?: AbortSignal): Promise<readonly CognitionMemoryRecord[]> {
    if (!this.active) throw new Error("CognitionCore is stopped");
    const mountedEntries = this.host ? sortFacetsByPriority(this.host.listFacets(cognitionMemoryProviderFacet)) : [];
    if (mountedEntries.length === 0) {
      return this.sleepWorker.runExperienceConsolidation(this.defaultMemory, signal);
    }

    const aggregated: CognitionMemoryRecord[] = [];
    for (const entry of mountedEntries) {
      signal?.throwIfAborted();
      const proxyProvider: CognitionMemoryProvider = {
        priority: entry.implementation.priority,
        retrieve: async (query, sig) =>
          (await this.host!.invokeFacetAsync(entry, (p) => p.retrieve(query, sig))) ?? [],
        store: async (record, sig) => {
          await this.host!.invokeFacetAsync(entry, (p) => p.store?.(record, sig));
        },
        revise: async (input, sig) =>
          (await this.host!.invokeFacetAsync(entry, (p) => p.revise?.(input, sig))) ?? {
            updatedTarget: false,
            invalidatedMemoryIds: []
          }
      };
      const items = await this.sleepWorker.runExperienceConsolidation(proxyProvider, signal);
      aggregated.push(...items);
    }

    if (this.defaultMemory.listAll().length > 0) {
      const localItems = await this.sleepWorker.runExperienceConsolidation(this.defaultMemory, signal);
      aggregated.push(...localItems);
    }
    return aggregated;
  }

  /**
   * Stamps `AgentStepManifest.contextProvenance` onto an active task's `based_on_memory_ids` so JTMS
   * premise invalidation can deterministically halt downstream tasks without LLM self-reporting.
   */
  stampTaskStepProvenance(taskId: string, manifest: Pick<AgentStepManifest, "contextProvenance">): void {
    const prov = manifest.contextProvenance;
    if (!prov || prov.memoryIds.length === 0) return;
    const snap = this.getSnapshot();
    const active = snap.D4_COMMITMENTS_TASKS.active_tasks[taskId];
    if (!active) return;
    const merged = [...new Set([...(active.based_on_memory_ids ?? []), ...prov.memoryIds])];
    this.submitProposal({
      proposal_id: `prov_stamp:${taskId}:${this.clock.nowMs()}`,
      domain: "D4_COMMITMENTS_TASKS",
      base_rev: snap.domain_revs.D4_COMMITMENTS_TASKS,
      source_event_ids: [...prov.eventIds],
      based_on_memory_ids: merged,
      payload: {
        task: {
          ...active,
          based_on_memory_ids: merged
        }
      }
    });
  }

  compileBlackboard(
    policy: BlackboardPolicy,
    audienceScope: AudienceScope | string,
    lastUserInteractionTsMs?: number
  ): Promise<CompiledBlackboard> {
    return this.blackboard.compile(
      this.getSnapshot(),
      { include_custom_domains: true, ...policy },
      audienceScope,
      lastUserInteractionTsMs
    );
  }
}
