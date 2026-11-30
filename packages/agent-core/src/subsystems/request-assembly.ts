import { ExtensionCoreHost, sortFacetsByPriority, type ExtensionHostView, type FacetRegistration } from "@ai0/extension-core";
import { randomUUID } from "node:crypto";
import {
  AgentPromptInputSchema,
  AgentUserQuestionsSchema,
  AuthorityRoleSchema,
  AudienceScopeSchema,
  measureMessageContentChars,
  sliceMessageContentToBudget,
  type AgentContextContributor,
  type AgentBackgroundJobSpec,
  type AgentContextFragment,
  type AgentFragmentTrace,
  type AgentExecutionGuard,
  type AgentHistoryCompaction,
  type AgentMessageContent,
  type AgentModelAdapter,
  type AgentOutputProfile,
  type AgentPromptInput,
  type AgentReplayTurn,
  type AgentRequestMessage,
  type AgentRound,
  type AgentSkillManual,
  type AgentStepManifest,
  type AgentToolCall,
  type AgentToolDefinition,
  type AgentToolProvider,
  type AgentToolScope,
  type AgentContextProvenanceStamp,
  type ApprovalResumeDecision,
  type AudienceScope,
  type AuthorityRole,
  type CapabilityRisk,
  type PreparedAgentRequest,
  type SuspendedTurnCheckpoint,
  type TaintLevel
} from "@ai0/protocol";
import { effectiveRunTokenBudget, RunTokenLedger } from "../kernel/token-usage.js";
import { abortable } from "../kernel/abortable.js";
import {
  appendAgentHistory,
  appendAgentRounds,
  collectStepContextProvenance,
  fingerprintContent,
  orderMessagesForPrefixStability,
  projectPromptInputs
} from "../kernel/authority-lanes.js";
import {
  computeToolIdempotencyKey,
  pendingToolReconciliation,
  requiresToolReconciliation,
  type ExecutionIdempotencyEntry,
  type ExecutionIdempotencyLedger
} from "../kernel/idempotency-ledger.js";
import {
  resumeKernelAgentTurn,
  runKernelAgentTurn,
  type AgentRunResult,
  type ApprovedActionTurn,
  type KernelAgentOptions,
  type KernelDispatchedTool,
  type KernelSelectedModel,
  type ToolPreExecutionCheckResult
} from "../kernel/turn-runtime.js";
import {
  ARTIFACT_READER,
  createArtifactReader,
  measureRoundsChars,
  offloadOversizedToolProjection,
  pruneToolResults,
  runContextCompactionIfNeeded,
  type ArtifactOffloadStorePort,
  type ToolOutputOffloadOptions
} from "./context-compactor.js";
import {
  agentContextContributorFacet,
  agentExecutionGuardFacet,
  agentModelAdapterFacet,
  agentSkillManualFacet,
  agentToolProviderFacet
} from "./facets.js";

export interface AgentToolAuthorizationMeta {
  readonly capabilityRisk?: CapabilityRisk;
  readonly resultTaint?: TaintLevel;
  readonly activeTurnTaint: TaintLevel;
}

export type ToolApprovalPolicyVerdict = "allow" | "deny" | "suspend_for_approval";

export interface AgentHostTool {
  readonly definition: AgentToolDefinition;
  readonly isLive?: () => boolean;
}

const HOST_TASK_TOOL_PACKAGE_ID = "host.task";

/** These grants belong to the host. An extension cannot promote its own fragments to instructions. */
export interface AgentBindings {
  usageLedger?: import("@ai0/protocol").AgentUsageLedger;
  host: ExtensionHostView;
  /** Invocation-local tools whose names are reserved against mounted providers for this run. */
  hostTools?: readonly AgentHostTool[];
  toolScope?: AgentToolScope;
  startJob?(owner: AgentToolScope, spec: AgentBackgroundJobSpec, lifetime?: AbortSignal, release?: () => void): { jobId: string };
  sourceEventId?: string;
  modelPackageId?: string;
  modelPackageIds?: readonly string[];
  manualPackageIds?: readonly string[];
  initialTaint?: TaintLevel;
  idempotencyLedger?: ExecutionIdempotencyLedger;
  idempotencyScopeId?: string;
  artifactStore?: ArtifactOffloadStorePort;
  artifactOffloadOptions?: ToolOutputOffloadOptions;
  maxHistoryCharsBeforeCompaction?: number;
  keepRecentRoundsOnCompaction?: number;
  allowsTool?(packageId: string, name: string, meta: AgentToolAuthorizationMeta): boolean;
  /** Optional policy hook allowing tools that require human confirmation to stay visible and suspend mid-turn when called. */
  checkToolApproval?(
    packageId: string,
    call: AgentToolCall,
    meta: AgentToolAuthorizationMeta
  ): { readonly decision: ToolApprovalPolicyVerdict; readonly reason?: string } | Promise<{ readonly decision: ToolApprovalPolicyVerdict; readonly reason?: string }>;
  toolPriority?(packageId: string): number;
  allowsContext?(packageId: string, audience: AudienceScope): boolean;
  contextRole?(packageId: string, fragment?: AgentContextFragment): AuthorityRole;
  contextPriority?(packageId: string): number;
  /** An explicit shared slot allows otherwise independent sources to replace one another. */
  contextSlot?(packageId: string, fragmentId: string): string | undefined;
  audience?: AudienceScope;
  /** The current top-level owner turn has an interactive question handler. */
  allowUserQuestions?: boolean;
}

export interface BoundTool extends KernelDispatchedTool {
  entry: FacetRegistration<AgentToolProvider>;
}

export interface AgentOptions extends Omit<KernelAgentOptions, "stepCompiler"> {
  bindings?: AgentBindings;
  /** Attach invocation-local inputs to the next actual model request. */
  takeStepInputs?(): { inputs: readonly AgentPromptInput[]; persistentIds?: readonly string[]; onIncluded(ids: readonly string[]): void };
}

export function selectAgentModel(
  bindings: AgentBindings | undefined,
  direct: AgentModelAdapter | undefined
): KernelSelectedModel {
  const candidateIds = [
    ...(bindings?.modelPackageId ? [bindings.modelPackageId] : []),
    ...(bindings?.modelPackageIds ?? [])
  ];
  if (candidateIds.length === 0) {
    if (!direct) throw new Error("Select an agent model adapter");
    return { adapter: direct, identity: { id: "direct" }, live: () => true, lease: undefined };
  }
  if (direct) throw new Error("Select one model adapter per run");
  const host = bindings!.host;
  const allEntries = host.listFacets(agentModelAdapterFacet);

  if (candidateIds.length === 1) {
    const targetId = candidateIds[0]!;
    const entries = allEntries.filter((entry) => entry.packageId === targetId);
    const entry = entries[0];
    if (entries.length !== 1 || !entry) throw new Error(`Model adapter unavailable or ambiguous: ${targetId}`);
    const live = () =>
      host.listFacets(agentModelAdapterFacet).includes(entry) &&
      host.allowsAudienceScope(entry.packageId, bindings!.audience ?? "only_owner", entry.facetId);
    if (!live()) throw new Error("Model adapter audience denied");
    return {
      adapter: agentModelAdapterFacet.parse(entry.implementation),
      identity: { id: entry.packageId, generation: entry.generation },
      live,
      lease: () => host.leaseFacet(entry),
      allowsNetwork: () => host.allowsNetworkAccess(entry.packageId)
    };
  }

  for (const targetId of candidateIds) {
    const entries = allEntries.filter((entry) => entry.packageId === targetId);
    if (entries.length !== 1) continue;
    const entry = entries[0]!;
    const live = () =>
      host.listFacets(agentModelAdapterFacet).includes(entry) &&
      host.allowsAudienceScope(entry.packageId, bindings!.audience ?? "only_owner", entry.facetId);
    if (!live()) continue;
    return {
      adapter: agentModelAdapterFacet.parse(entry.implementation),
      identity: { id: entry.packageId, generation: entry.generation },
      live,
      lease: () => host.leaseFacet(entry),
      allowsNetwork: () => host.allowsNetworkAccess(entry.packageId)
    };
  }
  throw new Error(`No live authorized model adapter available in fallback chain: ${candidateIds.join(", ")}`);
}

function selectedManuals(bindings: AgentBindings) {
  const selected = bindings.manualPackageIds ?? [];
  const entries = bindings.host
    .listFacets(agentSkillManualFacet)
    .filter(
      (entry) =>
        selected.includes(entry.packageId) && entry.implementation.isCurrent?.() !== false &&
        allowedContext(bindings, entry, bindings.audience ?? "only_owner")
    );
  if (selected.some((id) => !entries.some((entry) => entry.packageId === id))) {
    throw new Error("Selected skill unavailable");
  }
  return entries;
}

function taintRank(level: TaintLevel): number {
  if (level === "untrusted_external") return 2;
  if (level === "semi_trusted_friend") return 1;
  return 0;
}

export function resolveTurnActiveTaint(
  bindings: AgentBindings | undefined,
  rounds: readonly AgentRound[]
): TaintLevel {
  let active: TaintLevel = bindings?.initialTaint ?? "trusted_owner";
  if (!bindings || !rounds.length) return active;
  const taintByTool = new Map<string, TaintLevel>();
  const hostTools = new Map(bindings.hostTools?.map(({ definition }) => [definition.name, definition]));
  for (const entry of bindings.host.listFacets(agentToolProviderFacet)) {
    for (const tool of entry.implementation.tools) {
      if (
        !hostTools.has(tool.name) &&
        tool.resultTaint &&
        (!taintByTool.has(tool.name) || taintRank(tool.resultTaint) > taintRank(taintByTool.get(tool.name)!))
      ) {
        taintByTool.set(tool.name, tool.resultTaint);
      }
    }
  }
  for (const tool of hostTools.values()) {
    if (tool.resultTaint) taintByTool.set(tool.name, tool.resultTaint);
  }
  for (const round of rounds) {
    for (const receipt of round.receipts) {
      for (const produced of [taintByTool.get(receipt.call.name),
        receipt.result.status === "failed" ? undefined : receipt.result.resultTaint]) {
        if (produced && taintRank(produced) > taintRank(active)) active = produced;
      }
    }
  }
  return active;
}

function bindTools(
  bindings: AgentBindings | undefined,
  activeTurnTaint: TaintLevel,
  step: number,
  runId: string,
  priorRounds: readonly AgentRound[],
  provenance: AgentContextProvenanceStamp,
  onArtifactOffloaded?: (callId: string, artifactId: string, byteLength: number) => void
) {
  const tools = new Map<string, BoundTool>();
  if (!bindings) return tools;
  const manuals = selectedManuals(bindings);
  const audience = bindings.audience ?? "only_owner";
  const scope = bindings.toolScope?.audience === audience ? Object.freeze({ ...bindings.toolScope }) : undefined;
  const isQuestionTool = (packageId: string, name: string) => packageId === "runtime.intrinsic" && name === "agent.ask_user";
  const skillTools = new Set(["agent.list_skills", "agent.activate_skill", "agent.read_skill_resource"]);

  const authorizationMeta = (tool: AgentToolDefinition): AgentToolAuthorizationMeta => ({
    capabilityRisk: tool.capabilityRisk,
    resultTaint: tool.resultTaint,
    activeTurnTaint
  });
  const allowed = (packageId: string, tool: AgentToolDefinition, isHostTool: boolean) =>
    packageId === ARTIFACT_READER || (
    (tool.name !== "agent.ask_user" || (isQuestionTool(packageId, tool.name) && bindings.allowUserQuestions === true &&
      scope?.principalTrust === "owner_verified" && audience === "only_owner")) &&
    (isHostTool ? audience === "only_owner" : bindings.host.allowsAudienceScope(packageId, audience, agentToolProviderFacet.id)) &&
    bindings.allowsTool?.(packageId, tool.name, authorizationMeta(tool)) === true &&
    (bindings.audience ?? "only_owner") === audience &&
    manuals.every(
      (entry) =>
        bindings.host.listFacets(agentSkillManualFacet).includes(entry) &&
        entry.implementation.isCurrent?.() !== false &&
        (!entry.implementation.allowedTools || entry.implementation.allowedTools.includes(tool.name) ||
          packageId === "runtime.intrinsic" && skillTools.has(tool.name))
    ));

  const add = (
    entry: BoundTool["entry"],
    tool: AgentToolDefinition,
    mounted: () => boolean,
    lease?: KernelDispatchedTool["lease"],
    isHostTool = false
  ) => {
    const { name } = tool;
    if ((isHostTool && !mounted()) || !allowed(entry.packageId, tool, isHostTool)) return;
    if (tools.has(name)) {
      const existing = tools.get(name)!;
      if (bindings.toolPriority) {
        const candidatePrio = bindings.toolPriority(entry.packageId);
        const existingPrio = bindings.toolPriority(existing.entry.packageId);
        if (candidatePrio > existingPrio) return;
        if (candidatePrio === existingPrio) {
          throw new Error(`Ambiguous visible tool: ${name}`);
        }
      } else {
        throw new Error(`Ambiguous visible tool: ${name}`);
      }
    }
    const schema = (value: AgentToolDefinition["inputSchema"]) => ({
      jsonSchema: structuredClone(value.jsonSchema),
      parse: value.parse.bind(value)
    });
    const rawExecute = tool.execute.bind(tool);
    const rawProject = tool.project.bind(tool);

    const checkApproval = async (call: AgentToolCall, currentStep: number, preApproved = false): Promise<ToolPreExecutionCheckResult> => {
      const notices: string[] = [];
      const guards = sortFacetsByPriority(bindings.host.listFacets(agentExecutionGuardFacet)).filter((g) =>
        bindings.host.allowsAudienceScope(g.packageId, audience, g.facetId)
      );
      for (const guardEntry of guards) {
        if (!guardEntry.implementation.beforeToolCall) continue;
        const decision = await bindings.host.invokeFacetAsync(guardEntry, (guard) =>
          guard.beforeToolCall!({
            runId,
            step: currentStep,
            call,
            priorRounds,
            audience,
            activeTurnTaint
          })
        );
        if (decision?.action === "block") return { kind: "deny", reason: `EXECUTION_GUARD_BLOCKED:${decision.reason}` };
        if (decision?.action === "allow" && decision.notice) notices.push(decision.notice);
        if (decision?.action === "suspend_for_approval" && !preApproved) {
          return { kind: "suspend_for_approval", reason: decision.reason };
        }
      }
      const allowed = { kind: "allow" as const, ...(notices.length ? { notice: notices.join("\n") } : {}) };
      if (preApproved) return allowed;
      if (bindings.checkToolApproval) {
        const verdict = await bindings.checkToolApproval(entry.packageId, call, authorizationMeta(tool));
        if (verdict.decision === "deny") return { kind: "deny", reason: verdict.reason ?? `Tool ${name} was denied` };
        if (verdict.decision === "suspend_for_approval") {
          return {
            kind: "suspend_for_approval",
            reason: verdict.reason ?? `Tool ${name} requires owner approval`
          };
        }
      }
      if (isQuestionTool(entry.packageId, name)) {
        const parsed = AgentUserQuestionsSchema.safeParse(
          typeof call.input === "object" && call.input !== null && "questions" in call.input ? call.input.questions : undefined
        );
        return parsed.success
          ? { kind: "user_question", questions: parsed.data }
          : { kind: "deny", reason: `INVALID_USER_QUESTIONS: ${parsed.error.message}` };
      }
      if (tool.requiresApproval) {
        return { kind: "suspend_for_approval", reason: `Tool ${name} requires explicit approval` };
      }
      return allowed;
    };

    const definition: AgentToolDefinition = {
      name,
      description: tool.description,
      ...(tool.capabilityRisk ? { capabilityRisk: tool.capabilityRisk } : {}),
      ...(tool.resultTaint ? { resultTaint: tool.resultTaint } : {}),
      ...(tool.concurrencySafe !== undefined ? { concurrencySafe: tool.concurrencySafe } : {}),
      ...(tool.timeoutMs !== undefined ? { timeoutMs: tool.timeoutMs } : {}),
      ...(tool.requiresApproval !== undefined ? { requiresApproval: tool.requiresApproval } : {}),
      ...(tool.compensate ? { compensate: tool.compensate.bind(tool) } : {}),
      ...(tool.dynamicCapabilityContract
        ? { dynamicCapabilityContract: structuredClone(tool.dynamicCapabilityContract) }
        : {}),
      inputSchema: schema(tool.inputSchema),
      resultSchema: schema(tool.resultSchema),
      execute: async (call, sig, ctx) => {
        if (tool.dynamicCapabilityContract) {
          const { namespace, name: capName, version } = tool.dynamicCapabilityContract;
          try {
            bindings.host.validateDynamicContractPayload("agent_capability", namespace, capName, version, call.input);
          } catch (error) {
            return {
              status: "failed",
              error: `DYNAMIC_CAPABILITY_INVALID:${error instanceof Error ? error.message : String(error)}`
            };
          }
        }

        const guards = sortFacetsByPriority(bindings.host.listFacets(agentExecutionGuardFacet)).filter((g) =>
          bindings.host.allowsAudienceScope(g.packageId, audience, g.facetId)
        );
        const effectiveRisk: CapabilityRisk = tool.capabilityRisk ?? "high_side_effect_privileged";
        const ledger = effectiveRisk === "read_only_safe" ? undefined : bindings.idempotencyLedger;
        const scopeId = bindings.idempotencyScopeId;
        let execution: ExecutionIdempotencyEntry | undefined;
        if (ledger && scopeId) {
          const computedKey = computeToolIdempotencyKey(scopeId, name, call.input, {
            stepIndex: step,
            callOrdinal: ctx?.callOrdinal ?? 0
          });
          const replayed = ledger.lookupAndCountReplay(computedKey.idempotencyKey);
          if (replayed) return replayed.result;
          const unresolved = ledger.listByScope(scopeId).find(entry => entry.toolName === name &&
            entry.inputHash === computedKey.inputHash && requiresToolReconciliation(entry.result));
          if (unresolved) return unresolved.result;
          sig.throwIfAborted();
          execution = { ...computedKey, scopeId, toolName: name, recordedAtStep: step,
            result: pendingToolReconciliation() };
          ledger.set(execution);
        }

        let executing = true;
        const requireActiveGrant = () => {
          sig.throwIfAborted();
          if (!executing || !mounted() || !allowed(entry.packageId, tool, isHostTool)) throw new Error("Tool grant expired");
        };
        const outPromise = async () => rawExecute(call, sig, { ...ctx, step, audience,
          ...(entry.packageId === "runtime.intrinsic" ? { usageLedger: bindings.usageLedger } : {}),
          ...(entry.packageId === "runtime.intrinsic" && skillTools.has(name) ? {
            allowsSkill: (packageId: string) => bindings.host.listFacets(agentSkillManualFacet)
              .some(item => item.packageId === packageId && allowedContext(bindings, item, audience))
          } : {}),
          ...(scope && bindings.startJob && effectiveRisk === "high_side_effect_privileged" && scope.principalTrust === "owner_verified" && audience === "only_owner"
            ? { backgroundJobs: { start: (spec: AgentBackgroundJobSpec) => {
              requireActiveGrant();
              const hold = lease?.();
              try {
                return bindings.startJob!(scope, spec, hold?.signal, hold?.dispose);
              } catch (error) { hold?.dispose(); throw error; }
            } } } : {}),
          ...(scope && bindings.artifactStore ? { media: { save(mimeType: string, bytes: Uint8Array) {
            requireActiveGrant();
            if (!/^(image\/(png|jpeg|webp|gif)|application\/pdf)$/.test(mimeType) || bytes.byteLength > 5 * 1024 * 1024) throw new Error("Invalid media");
            const artifactId = "media_" + randomUUID();
            const saved = bindings.artifactStore!.saveArtifact({ artifactId, callId: call.id, toolName: name, runId,
              scope, taint: "untrusted_external", byteLength: bytes.byteLength, fullContent: Buffer.from(bytes).toString("base64"),
              mediaMimeType: mimeType, previewText: mimeType, provenanceRefs: { memoryIds: provenance.memoryIds,
                eventIds: [...provenance.eventIds, ...(bindings.sourceEventId ? [bindings.sourceEventId] : [])] } });
            if (saved === false) throw new Error("Media source revoked");
            return { artifactId, mimeType, byteLength: bytes.byteLength };
          } } } : {})
        });
        let out = await outPromise().finally(() => { executing = false; });
        if (execution && !sig.aborted && (out.status === "verified" || out.status === "failed")) {
          ledger!.set({ ...execution, result: out });
        }

        for (const guardEntry of guards) {
          if (!guardEntry.implementation.afterToolCall) continue;
          const modified = await bindings.host.invokeFacetAsync(guardEntry, (guard) =>
            guard.afterToolCall!({
              runId,
              step,
              call,
              result: out,
              audience
            })
          );
          if (modified) {
            out = modified;
          }
        }

        return out;
      },
      project: rawProject
    };
    tools.set(name, {
      entry,
      definition,
      live: () => mounted() && allowed(entry.packageId, tool, isHostTool),
      lease,
      checkApproval,
      observeResult(result) {
        const levels = [tool.resultTaint, result.status === "failed" ? undefined : result.resultTaint];
        for (const level of levels) if (level && taintRank(level) > taintRank(activeTurnTaint)) activeTurnTaint = level;
      },
      executionContext: (callId, callOrdinal) => Object.freeze({ audience, scope, runId, callId, callOrdinal, activeTurnTaint }),
      projectResult(result, context) {
        if (result.status === "failed" || !bindings.artifactStore || name === ARTIFACT_READER) return result;
        const taint = [tool.resultTaint, result.resultTaint].reduce<TaintLevel>((current, level) =>
          level && taintRank(level) > taintRank(current) ? level : current, activeTurnTaint);
        const callId = context.callId!;
        const wrapped = offloadOversizedToolProjection(callId, name, result, bindings.artifactStore, bindings.artifactOffloadOptions, {
          runId, scope, taint,
          provenanceRefs: {
            memoryIds: [...new Set([...provenance.memoryIds, ...(result.provenanceRefs?.memoryIds ?? [])])],
            eventIds: [...new Set([...provenance.eventIds, ...(result.provenanceRefs?.eventIds ?? []),
              ...(bindings.sourceEventId ? [bindings.sourceEventId] : [])])]
          }
        });
        if (wrapped.offloaded) onArtifactOffloaded?.(callId, wrapped.offloaded.artifactId, wrapped.offloaded.byteLength);
        return wrapped.projected;
      },
      isConcurrencySafe: () =>
        tool.concurrencySafe !== undefined ? tool.concurrencySafe : tool.capabilityRisk === "read_only_safe"
    });
  };
  const hostToolNames = new Set<string>();
  if (bindings.artifactStore) {
    hostToolNames.add(ARTIFACT_READER);
    if (scope && bindings.artifactStore.hasArtifactsForScope(scope)) {
      const definition = createArtifactReader(bindings.artifactStore);
      add({ packageId: ARTIFACT_READER, facetId: agentToolProviderFacet.id, generation: 0, implementation: { tools: [definition] } },
        definition, () => true, undefined, true);
    }
  }
  for (const { definition, isLive } of bindings.hostTools ?? []) {
    if (hostToolNames.has(definition.name)) throw new Error(`Duplicate host task tool: ${definition.name}`);
    hostToolNames.add(definition.name);
    add(
      {
        packageId: HOST_TASK_TOOL_PACKAGE_ID,
        facetId: agentToolProviderFacet.id,
        generation: 0,
        implementation: { tools: [definition] }
      },
      definition,
      isLive ?? (() => true),
      undefined,
      true
    );
  }
  for (const entry of bindings.host.listFacets(agentToolProviderFacet)) {
    for (const tool of entry.implementation.tools) {
      if (hostToolNames.has(tool.name)) continue;
      add(
        entry,
        tool,
        () => bindings.host.listFacets(agentToolProviderFacet).includes(entry),
        () => bindings.host.leaseFacet(entry)
      );
    }
  }
  return tools;
}

interface Candidate extends AgentContextFragment {
  source: string;
  role: AuthorityRole;
  skillRole?: AuthorityRole;
  slot?: string;
  entry?: FacetRegistration<AgentContextContributor | AgentSkillManual>;
  mounted?: () => boolean;
  enteredModelStep?: number;
  acknowledge?: () => void;
}

const allowedContext = (bindings: AgentBindings, entry: FacetRegistration<unknown>, audience: AudienceScope) =>
  bindings.host.allowsAudienceScope(entry.packageId, audience, entry.facetId) &&
  bindings.allowsContext?.(entry.packageId, audience) !== false;

async function collectContext(
  inputs: readonly AgentPromptInput[],
  step: number,
  signal: AbortSignal,
  bindings?: AgentBindings,
  runId?: string
) {
  const candidates: Candidate[] = inputs.map((input, i) => {
    const value = AgentPromptInputSchema.parse(input);
    return {
      ...value,
      id: value.id ?? String(i),
      source: value.source ?? "input",
      version: value.version ?? "1"
    };
  });
  if (!bindings) return candidates;
  const audience = bindings.audience ?? "only_owner";
  for (const entry of selectedManuals(bindings)) {
    const manual = entry.implementation;
    const skillRole = manual.originTrust === "untrusted_workspace" ? "untrusted_observation"
      : manual.originTrust === "trusted_workspace" ? "developer_frame" : undefined;
    candidates.push({
      id: manual.id,
      source: entry.packageId,
      version: String(entry.generation),
      role: "untrusted_observation",
      skillRole,
      ...(manual.originTrust === "untrusted_workspace" ? { taint: "untrusted_external" as const } : {}),
      content: manual.instructions,
      entry,
      mounted: () =>
        bindings.manualPackageIds?.includes(entry.packageId) === true &&
        manual.isCurrent?.() !== false &&
        bindings.host.listFacets(agentSkillManualFacet).includes(entry)
    });
  }
  const entries = [...bindings.host.listFacets(agentContextContributorFacet)].sort(
    (a, b) =>
      (bindings.contextPriority?.(a.packageId) ?? 0) - (bindings.contextPriority?.(b.packageId) ?? 0) ||
      a.packageId.localeCompare(b.packageId)
  );
  for (const entry of entries) {
    signal.throwIfAborted();
    if (!allowedContext(bindings, entry, audience)) continue;
    const lease = bindings.host.leaseFacet(entry);
    const combined = AbortSignal.any([signal, lease.signal]);
    const fragments = await bindings.host
      .invokeFacetAsync(entry, async (implementation) => {
        let result: readonly AgentContextFragment[];
        try {
          result = await abortable(() => implementation.contribute({ step, audience, signal: combined, scope: bindings.toolScope, runId }), combined);
        } catch (error) {
          if (combined.aborted) return [];
          throw error;
        }
        if (
          !Array.isArray(result) ||
          !result.every(
            (item) =>
              typeof item?.id === "string" &&
              item.id &&
              typeof item.version === "string" &&
              item.version &&
              (typeof item.content === "string" || Array.isArray(item.content)) &&
              (item.audience === undefined || AudienceScopeSchema.safeParse(item.audience).success) &&
              (item.maxChars === undefined || (Number.isSafeInteger(item.maxChars) && item.maxChars >= 0))
          )
        ) {
          throw new TypeError("Invalid context fragments");
        }
        return result;
      })
      .finally(lease.dispose);
    signal.throwIfAborted();
    for (const item of fragments ?? []) {
      candidates.push({
        id: item.id,
        version: item.version,
        content: item.content,
        maxChars: item.maxChars,
        taint: item.taint,
        audience: item.audience,
        ...(item.provenanceRefs ? { provenanceRefs: item.provenanceRefs } : {}),
        role: "untrusted_observation",
        source: entry.packageId,
        entry,
        acknowledge: () => entry.implementation.onIncluded?.(item, bindings.toolScope, runId),
        mounted: () => bindings.host.listFacets(agentContextContributorFacet).includes(entry) &&
          (entry.implementation.isCurrent?.(item, bindings.toolScope, runId) ?? true)
      });
    }
  }
  return candidates;
}

export async function assembleAgentStep(options: {
  stepId: string;
  runId?: string;
  step: number;
  signal: AbortSignal;
  inputs: readonly AgentPromptInput[];
  rounds: readonly AgentRound[];
  settledRounds?: readonly AgentRound[];
  history?: readonly AgentReplayTurn[];
  historyCanSend?: () => boolean;
  summary?: string;
  activeTurnTaint?: TaintLevel;
  trigger?: "pressure" | "context_overflow";
  bindings?: AgentBindings;
  contextBudgetChars?: number;
  profile?: AgentOutputProfile;
  modelId?: string;
  projections?: AgentStepManifest["projections"];
  model: KernelSelectedModel;
  disableTools?: boolean;
  stepInputs?: ReturnType<NonNullable<AgentOptions["takeStepInputs"]>>;
  priorContextProvenance?: AgentContextProvenanceStamp;
  onArtifactOffloaded?: (callId: string, artifactId: string, byteLength: number) => void;
}) {
  const { stepId, step, signal, inputs, profile, model, bindings } = options;
  if (profile?.schema && !model.adapter.capabilities?.structuredOutput) {
    throw new Error("Adapter does not support structured output");
  }

  let effectiveRounds = structuredClone(options.rounds);
  let history = structuredClone(options.history ?? []);
  let summary = options.summary;
  let historyCompaction: AgentHistoryCompaction | undefined;
  let compactedRoundCount = 0;
  const pruned = { count: 0, removedCodePoints: 0 };
  const visibleArtifactIds = new Set<string>();
  const mediaCalls = new Map<string, string>();
  for (const round of [...history.flatMap(turn => turn.rounds), ...effectiveRounds]) {
    for (const receipt of round.receipts) {
      if (receipt.result.status === "failed") continue;
      const ref = receipt.result.value;
      if (ref && typeof ref === "object" && "type" in ref && ref.type === "media_ref" && "artifactId" in ref &&
        typeof ref.artifactId === "string" && bindings?.artifactStore?.hasArtifact(ref.artifactId, bindings.toolScope)) {
        visibleArtifactIds.add(ref.artifactId);
        mediaCalls.set(ref.artifactId, receipt.call.id);
      }
      if (!receipt.result.artifactRefId) continue;
      const artifactId = receipt.result.artifactRefId;
      if (bindings?.artifactStore?.hasArtifact(artifactId, bindings.toolScope)) visibleArtifactIds.add(artifactId);
      else receipt.result = { status: "failed", error: "TOOL_RESULT_NOT_AVAILABLE" };
    }
  }
  const candidates = await collectContext([...inputs, ...(options.stepInputs?.inputs ?? [])], step, signal, bindings, options.runId);
  const audience = bindings?.audience ?? "only_owner";
  for (const part of candidates) {
    if (part.entry && bindings) {
      part.role = AuthorityRoleSchema.parse(part.skillRole ?? bindings.contextRole?.(part.source, part) ?? "untrusted_observation");
      part.slot = bindings.contextSlot?.(part.source, part.id);
    }
  }
  const slot = (part: Candidate) =>
    JSON.stringify(
      part.slot === undefined
        ? [part.entry ? "extension" : "input", part.source, part.id, part.role]
        : ["slot", part.slot, part.role]
    );
  const permitted = (part: Candidate) =>
    !part.entry || (part.mounted?.() && allowedContext(bindings!, part.entry, audience));
  const visible = (part: Candidate) => permitted(part) && (!part.audience || part.audience === audience);
  const winners = new Map(candidates.filter(visible).map((part) => [slot(part), part]));

  const stagedIncluded: Array<{ candidateIndex: number; part: Candidate; content: AgentMessageContent; chars: number }> = [];
  const fragments: AgentFragmentTrace[] = [];
  let budget = options.contextBudgetChars ?? Infinity;
  if (options.contextBudgetChars !== undefined && (!Number.isSafeInteger(budget) || budget < 0)) {
    throw new RangeError("Invalid context budget");
  }
  for (const part of winners.values()) {
    if (part.role === "system_invariant") {
      const len = measureMessageContentChars(part.content);
      if ((part.maxChars ?? Infinity) < len || budget < len) {
        throw new RangeError("System invariants exceed context budget");
      }
      budget -= len;
    }
  }
  for (let idx = 0; idx < candidates.length; idx++) {
    const part = candidates[idx]!;
    const origChars = measureMessageContentChars(part.content);
    let reason: AgentFragmentTrace["reason"] = "included";
    let chars = 0;
    let sentContent: AgentMessageContent | undefined;

    if (!permitted(part)) reason = "revoked";
    else if (part.audience && part.audience !== audience) reason = "audience";
    else if (winners.get(slot(part)) !== part) reason = "replaced";
    else if (!budget && origChars > 0 && part.role !== "system_invariant") reason = "budget";
    else {
      const limit = part.role === "system_invariant" ? origChars : Math.min(budget, part.maxChars ?? Infinity);
      sentContent = part.role === "system_invariant" ? part.content : sliceMessageContentToBudget(part.content, limit);
      chars = measureMessageContentChars(sentContent);
      if (chars < origChars) reason = "trimmed";
      if (part.role !== "system_invariant") budget -= chars;
      stagedIncluded.push({ candidateIndex: idx, part, content: sentContent, chars });
    }
    fragments.push({
      source: part.source,
      sourceKind: part.entry ? "extension" : "input",
      generation: part.entry?.generation,
      id: part.id,
      version: part.version,
      role: part.role,
      chars,
      reason,
      originalChars: origChars,
      maxChars: part.maxChars,
      fingerprint: fingerprintContent(part.content),
      ...(sentContent === undefined ? {} : { sentFingerprint: fingerprintContent(sentContent) })
    });
  }

  const orderedIncluded = orderMessagesForPrefixStability(
    stagedIncluded.map((entry) => ({ ...entry, role: entry.part.role }))
  );

  const promptInputs: AgentPromptInput[] = [];
  for (const entry of orderedIncluded) {
    promptInputs.push({
      role: entry.role,
      content: entry.content,
      ...(entry.part.provenanceRefs
        ? {
            provenanceRefs: {
              ...(entry.part.provenanceRefs.memoryIds ? { memoryIds: [...entry.part.provenanceRefs.memoryIds] } : {}),
              ...(entry.part.provenanceRefs.eventIds ? { eventIds: [...entry.part.provenanceRefs.eventIds] } : {}),
              ...(entry.part.provenanceRefs.toolCallIds ? { toolCallIds: [...entry.part.provenanceRefs.toolCallIds] } : {})
            }
          }
        : {})
    });
  }
  const render = () => {
    const messages: AgentRequestMessage[] = [];
    const interjections = orderedIncluded.filter(({ part }) => part.source === "runtime.owner_steer" || part.source === "runtime.context_injection" ||
      (part.source === "agent.subagent_mailbox" && part.role === "user"));
    const interjectionSet = new Set(interjections);
    const append = (entry: typeof orderedIncluded[number]) => {
      fragments[entry.candidateIndex]!.messageIndex = messages.length;
      messages.push({ role: entry.role, content: entry.content });
    };
    const appendHistory = () => {
      if (summary) messages.push({ role: "untrusted_observation", content: summary });
      appendAgentHistory(messages, history);
    };
    let historyIncluded = false;
    for (const entry of orderedIncluded) {
      if (interjectionSet.has(entry)) continue;
      if (!historyIncluded && entry.role === "user") {
        appendHistory();
        historyIncluded = true;
      }
      append(entry);
    }
    if (!historyIncluded) appendHistory();
    const firstStep = step - effectiveRounds.length;
    const boundary = (entry: typeof orderedIncluded[number]) => entry.part.enteredModelStep ?? step;
    interjections.filter(entry => boundary(entry) <= firstStep).forEach(append);
    for (const [index, round] of effectiveRounds.entries()) {
      appendAgentRounds(messages, [round]);
      interjections.filter(entry => boundary(entry) === firstStep + index + 1).forEach(append);
    }
    return messages;
  };
  const fragmentTaint = stagedIncluded.reduce<TaintLevel>((level, entry) => {
    const taint = entry.part.taint;
    return entry.chars > 0 && entry.part.role === "untrusted_observation" && taint && taintRank(taint) > taintRank(level) ? taint : level;
  }, "trusted_owner");
  const settledRounds = options.settledRounds ?? options.rounds;
  const admittedTaint = (turns: readonly AgentReplayTurn[]) => [fragmentTaint, options.activeTurnTaint, ...turns.map(turn => turn.taint)]
    .reduce<TaintLevel>((current, level) => level && taintRank(level) > taintRank(current) ? level : current, resolveTurnActiveTaint(bindings, settledRounds));
  let activeTurnTaint = admittedTaint(history);
  const provenanceFor = (turns: readonly AgentReplayTurn[]) => {
    const currentProvenance = collectStepContextProvenance(promptInputs, [...turns.flatMap(turn => turn.rounds), ...settledRounds]);
    const priorProvenance = options.priorContextProvenance;
    return {
      memoryIds: [...new Set([...(priorProvenance?.memoryIds ?? []), ...currentProvenance.memoryIds])],
      eventIds: [...new Set([...(priorProvenance?.eventIds ?? []), ...currentProvenance.eventIds,
        ...turns.flatMap(turn => turn.coveredSourceEventIds ?? (turn.sourceEventId ? [turn.sourceEventId] : []))])],
      toolCallIds: [...new Set([...(priorProvenance?.toolCallIds ?? []), ...currentProvenance.toolCallIds])]
    };
  };
  const contextProvenance = provenanceFor(history);
  const availableTools = () =>
    !options.disableTools && model.adapter.capabilities?.tools
      ? bindTools(bindings, activeTurnTaint, step, options.runId ?? stepId, settledRounds, contextProvenance, options.onArtifactOffloaded)
      : new Map<string, BoundTool>();
  const describeTools = (binding: Map<string, BoundTool>) => [...binding.values()].map(({ definition }) => ({
    name: definition.name,
    description: definition.description,
    inputSchema: structuredClone(definition.inputSchema.jsonSchema)
  }));
  let bound = availableTools();
  let tools = describeTools(bound);
  const selectOutput = () => profile &&
    (tools.length > 0 && profile.schema
      ? undefined
      : { id: profile.id, version: profile.version, ...(profile.schema && { schema: structuredClone(profile.schema) }) });

  let output = selectOutput();
  let summarizedTurns: readonly AgentReplayTurn[] = [];
  let messages = render();
  const measure = () => model.adapter.measureInput?.({ messages, tools, output });
  const measurement = measure();
  const emergency = options.trigger === "context_overflow";
  const targetTokens = measurement
    ? Math.min(Math.floor(measurement.maxInputTokens * 0.9), emergency ? Math.floor(measurement.tokens * 0.75) : Infinity)
    : undefined;
  const initialSize = JSON.stringify(messages).length;
  const charLimit = bindings?.maxHistoryCharsBeforeCompaction;
  const overBudget = () =>
    (targetTokens !== undefined && (measure()?.tokens ?? 0) > targetTokens) ||
    (charLimit !== undefined && measureRoundsChars(effectiveRounds) > charLimit) ||
    (emergency && targetTokens === undefined && JSON.stringify(messages).length > initialSize * 0.75);
  const keep = emergency ? 1 : (bindings?.keepRecentRoundsOnCompaction ?? 2);
  if (overBudget()) {
    const prune = (rounds: readonly AgentRound[]) => {
      const result = pruneToolResults(rounds, emergency ? 192 : 1024);
      pruned.count += result.count;
      pruned.removedCodePoints += result.removedCodePoints;
      return result.rounds;
    };
    history = history.map(turn => ({ ...turn, rounds: prune(turn.rounds) }));
    const cutoff = Math.max(0, effectiveRounds.length - keep);
    effectiveRounds = [...prune(effectiveRounds.slice(0, cutoff)), ...effectiveRounds.slice(cutoff)];
    messages = render();
  }
  const appendSummary = (text: string) => {
    summary = Array.from([summary, text].filter(Boolean).join("\n")).slice(-2048).join("");
  };
  if (overBudget() && history.length) {
    const drop = Math.max(1, history.length - (emergency ? 0 : 1));
    const removed = history.slice(0, drop);
    history = history.slice(drop);
    const summaryLines = removed.map(turn => {
      const user = typeof turn.user === "string" ? Array.from(turn.user).slice(0, 100).join("") : "";
      const answer = Array.from(turn.rounds.at(-1)?.text ?? "").slice(0, 100).join("");
      return [user, answer].filter(Boolean).join(" → ");
    }).filter(Boolean);
    if (summaryLines.length) {
      summarizedTurns = removed.filter(turn => typeof turn.user === "string" && turn.user.length || turn.rounds.at(-1)?.text);
      const text = "[Earlier conversation]\n" + summaryLines.join("\n");
      appendSummary(text);
      const coveredSourceEventIds = [...new Set(summarizedTurns.flatMap(turn =>
        turn.coveredSourceEventIds ?? (turn.sourceEventId ? [turn.sourceEventId] : [])))];
      if (coveredSourceEventIds.length) historyCompaction = { summary: text, coveredSourceEventIds };
    }
    compactedRoundCount += removed.length;
    messages = render();
  }
  if (overBudget() && effectiveRounds.length > keep) {
    const compacted = await runContextCompactionIfNeeded({
      rounds: effectiveRounds,
      maxHistoryChars: charLimit ?? 4096,
      keepRecentRounds: keep,
      host: bindings?.host,
      audience,
      signal,
      force: true,
      trigger: emergency ? "context_overflow" : "pressure"
    });
    if (compacted.compactedRoundCount) {
      effectiveRounds = [...compacted.retainedRounds];
      compactedRoundCount += compacted.compactedRoundCount;
      appendSummary(compacted.summaryText);
      messages = render();
    }
  }
  if (emergency && overBudget()) {
    const result = pruneToolResults(effectiveRounds, 128);
    effectiveRounds = result.rounds;
    pruned.count += result.count;
    pruned.removedCodePoints += result.removedCodePoints;
    messages = render();
  }
  if (overBudget() && summary) {
    summary = "";
    summarizedTurns = [];
    historyCompaction = undefined;
    messages = render();
  }
  const admittedTurns = [...history, ...summarizedTurns];
  Object.assign(contextProvenance, provenanceFor(admittedTurns));
  const finalTaint = admittedTaint(admittedTurns);
  if (finalTaint !== activeTurnTaint) {
    activeTurnTaint = finalTaint;
    const previous = { bound, tools, output };
    bound = availableTools();
    tools = describeTools(bound);
    output = selectOutput();
    const finalBudget = measure();
    if (finalBudget && finalBudget.tokens > finalBudget.maxInputTokens) ({bound,tools,output} = previous);
  }

  const invariantPrefixMessages = messages.filter(
    (m) => m.role === "system_invariant" || m.role === "developer_frame"
  );
  const prefixFingerprint = fingerprintContent(
    JSON.stringify({ invariantPrefixMessages, tools })
  );

  const finalMeasurement = measure();
  const manifest: AgentStepManifest = {
    ...(pruned.count ? { prunedToolResults: {trigger: emergency ? "context_overflow" as const : "pressure" as const, ...pruned} } : {}),
    inputBudget: finalMeasurement ? {size:finalMeasurement.tokens, unit:"tokens", maxInputTokens:finalMeasurement.maxInputTokens} :
      {size:Buffer.byteLength(JSON.stringify([messages,tools,output])), unit:"bytes"},
    stepId,
    step,
    fragments,
    projections: options.projections && structuredClone(options.projections),
    responseContract: profile?.id ?? "agent.standard_v1",
    model: { ...model.identity, ...(options.modelId && { requestedId: options.modelId }) },
    output,
    contextBudgetChars: options.contextBudgetChars,
    prefixFingerprint,
    contextProvenance,
    tools: [...bound.values()].map(({ entry, definition }) => ({
      name: definition.name,
      packageId: entry.packageId,
      generation: entry.generation,
      ...(definition.capabilityRisk ? { capabilityRisk: definition.capabilityRisk } : {})
    })),
    fingerprint: fingerprintContent(JSON.stringify({ messages, tools, output }))
  };
  const request: PreparedAgentRequest = {
    ...(bindings?.artifactStore && bindings.toolScope ? { resolveMedia: (callId: string, id: string) => {
      if (!id.startsWith("media_") || mediaCalls.get(id) !== callId || !bindings.artifactStore!.hasArtifact(id, bindings.toolScope)) return;
      const media = bindings.artifactStore!.getArtifact(id);
      if (media?.callId === callId && media.mediaMimeType) return { mimeType: media.mediaMimeType, data: media.fullContent };
    } } : {}),
    step,
    signal,
    rounds: effectiveRounds,
    messages,
    tools,
    output,
    manifest,
    prompt: projectPromptInputs(promptInputs)
  };
  const canSend = () => {
    if (options.historyCanSend?.() === false) return false;
    if ((bindings?.audience ?? "only_owner") !== audience || [...bound.values()].some((tool) => !tool.live())) {
      return false;
    }
    if ([...visibleArtifactIds].some(id => !bindings?.artifactStore?.hasArtifact(id, bindings.toolScope))) return false;
    return candidates.every(
      (part, index) =>
        !part.entry ||
        fragments[index]?.messageIndex === undefined ||
        (permitted(part) &&
          (part.skillRole ?? bindings?.contextRole?.(part.source, part) ?? "untrusted_observation") === part.role &&
          bindings?.contextSlot?.(part.source, part.id) === part.slot)
    );
  };
  return {
    request,
    bound,
    canSend,
    history,
    historyCompaction,
    activeTaint: activeTurnTaint,
    summary,
    pruned,
    compactedRounds: effectiveRounds,
    compactedRoundCount,
    onModelRequest: () => {
      for (const entry of new Set(candidates.map(part => part.entry))) {
        if (entry && "onRequest" in entry.implementation) entry.implementation.onRequest?.(bindings?.toolScope, options.runId);
      }
      for (const slot of stagedIncluded) if (fragments[slot.candidateIndex]?.reason === "included") slot.part.acknowledge?.();
      const selected = options.stepInputs?.inputs.flatMap(input => input.id &&
        !options.stepInputs?.persistentIds?.includes(input.id) && fragments.some(part => part.id === input.id &&
          part.source === (input.source ?? "input") && part.messageIndex !== undefined && part.chars > 0)
        ? [input.id] : []);
      if (selected?.length) options.stepInputs?.onIncluded(selected);
    },
    onModelSettlement: options.stepInputs && (() => {
      const included = new Set(fragments.filter(part => part.reason === "included" && part.messageIndex !== undefined).map(part => part.id));
      const retained = options.stepInputs!.inputs.filter(part => part.id && options.stepInputs!.persistentIds?.includes(part.id) && included.has(part.id));
      if (retained.length) options.stepInputs!.onIncluded(retained.map(part => part.id!));
      return retained.map(part => ({ ...part, enteredModelStep: step }));
    })
  };
}

export type ContextAssemblyManifest = AgentStepManifest;
export class ContextAssemblyCompiler {
  compile = assembleAgentStep;

  async preview(options: AgentOptions) {
    const model = selectAgentModel(options.bindings, options.adapter);
    const { request } = await this.compile({
      inputs: options.inputs,
      history: options.history,
      bindings: options.bindings,
      model,
      modelId: options.modelId,
      stepId: (options.runId ?? "preview") + "/0",
      step: 0,
      signal: options.signal,
      profile: options.profile,
      projections: options.projections,
      contextBudgetChars: options.contextBudgetChars,
      rounds: []
    });
    return { messages: request.messages, tools: request.tools, output: request.output, manifest: request.manifest };
  }
}

function withUsageLedger(bindings: AgentBindings, usageLedger: NonNullable<AgentBindings["usageLedger"]>): AgentBindings {
  return { ...bindings, usageLedger, get manualPackageIds() { return bindings.manualPackageIds; } };
}

export async function runAgentTurn(options: AgentOptions | ApprovedActionTurn): Promise<AgentRunResult> {
  if ("action" in options) {
    return runKernelAgentTurn(options);
  }
  if (options.bindings && options.executeTool) {
    throw new Error("Explicit tool dispatch conflicts with host bindings");
  }
  if (!options.bindings) {
    return runKernelAgentTurn(options);
  }
  const usageLedger = options.usageLedger ?? new RunTokenLedger(options.maxRunTokens);
  const bindings = withUsageLedger(options.bindings, usageLedger);
  return runKernelAgentTurn({
    ...options, usageLedger,
    audience: bindings.audience,
    stepCompiler: createStepCompiler(options, bindings)
  });
}

export async function resumeAgentTurn(
  checkpoint: SuspendedTurnCheckpoint,
  decision: ApprovalResumeDecision,
  options: Omit<AgentOptions, "inputs" | "runId">
): Promise<AgentRunResult> {
  if (!options.bindings) {
    return resumeKernelAgentTurn(checkpoint, decision, { ...options, maxRunTokens: effectiveRunTokenBudget(options.maxRunTokens, checkpoint.maxRunTokens) });
  }
  const usageLedger = options.usageLedger ?? new RunTokenLedger(effectiveRunTokenBudget(options.maxRunTokens, checkpoint.maxRunTokens));
  const bindings = withUsageLedger(options.bindings, usageLedger);
  return resumeKernelAgentTurn(checkpoint, decision, {
    ...options, usageLedger,
    audience: bindings.audience,
    stepCompiler: createStepCompiler(options, bindings)
  });
}

function createStepCompiler(
  options: Pick<AgentOptions, "takeStepInputs" | "onLifecycleEvent">,
  bindings: AgentBindings
): NonNullable<KernelAgentOptions["stepCompiler"]> {
  const compiler = new ContextAssemblyCompiler();
  let stepId: string | undefined;
  let stepInputs: ReturnType<NonNullable<AgentOptions["takeStepInputs"]>> | undefined;
  let builtinGuard: { host: ExtensionCoreHost; entry: FacetRegistration<AgentExecutionGuard> } | undefined;
  return {
    selectModel: direct => selectAgentModel(bindings, direct),
    invokeLoopGuard(guard, context) {
      if (!builtinGuard) {
        const host = new ExtensionCoreHost();
        host.mountPackage({
          manifest: {
            manifest_version: "2.0.0", extension_id: "builtin.execution-hygiene", version: "1.0.0", author: "ai0",
            display_name: "Execution Hygiene", carrier_kind: "native_code_plugin", facets: [agentExecutionGuardFacet.id],
            permissions: { read_blackboard_domains: [], propose_mutation_domains: [], max_audience_scope: "public_all", network_access: false }
          },
          activate(scope) { scope.contributeFacet(agentExecutionGuardFacet, guard); }
        });
        const [entry] = host.listFacets(agentExecutionGuardFacet);
        if (!entry) throw new Error("Failed to mount the built-in execution guard");
        builtinGuard = { host, entry };
      }
      return builtinGuard.host.invokeFacet(builtinGuard.entry, facet => facet.beforeToolCall?.(context));
    },
    compile: stepOptions => {
      if (stepId !== stepOptions.stepId) {
        stepId = stepOptions.stepId;
        stepInputs = !stepOptions.resumingToolCalls ? options.takeStepInputs?.() : undefined;
      }
      return compiler.compile({
        ...stepOptions,
        bindings,
        stepInputs,
        onArtifactOffloaded: (callId, artifactId, byteLength) => options.onLifecycleEvent?.({
          kind: "artifact_offloaded", runId: stepOptions.runId, step: stepOptions.step, callId, artifactId, byteLength
        })
      });
    }
  };
}

export class AgentCoreRuntime {
  runTurn(options: AgentOptions) {
    return runAgentTurn(options);
  }
  resumeTurn(
    checkpoint: SuspendedTurnCheckpoint,
    decision: ApprovalResumeDecision,
    options: Omit<AgentOptions, "inputs" | "runId">
  ) {
    return resumeAgentTurn(checkpoint, decision, options);
  }
  startTurn(options: Omit<AgentOptions, "signal"> & { signal?: AbortSignal }) {
    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    return { result: this.runTurn({ ...options, signal }), cancel: (reason?: unknown) => controller.abort(reason) };
  }
}
