import { sortFacetsByPriority, type ExtensionHostView, type FacetRegistration } from "@ai0/extension-core";
import {
  AgentPromptInputSchema,
  AuthorityRoleSchema,
  AudienceScopeSchema,
  measureMessageContentChars,
  sliceMessageContentToBudget,
  type AgentContextContributor,
  type AgentContextFragment,
  type AgentFragmentTrace,
  type AgentMessageContent,
  type AgentModelAdapter,
  type AgentOutputProfile,
  type AgentPromptInput,
  type AgentRequestMessage,
  type AgentRound,
  type AgentSkillManual,
  type AgentStepManifest,
  type AgentToolCall,
  type AgentToolDefinition,
  type AgentToolProvider,
  type ApprovalResumeDecision,
  type AudienceScope,
  type AuthorityRole,
  type CapabilityRisk,
  type PreparedAgentRequest,
  type SuspendedTurnCheckpoint,
  type TaintLevel
} from "@ai0/protocol";
import { abortable } from "../kernel/abortable.js";
import {
  collectStepContextProvenance,
  fingerprintContent,
  orderMessagesForPrefixStability,
  projectPromptInputs
} from "../kernel/authority-lanes.js";
import {
  computeToolIdempotencyKey,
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
  offloadOversizedToolProjection,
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

/** These grants belong to the host. An extension cannot promote its own fragments to instructions. */
export interface AgentBindings {
  host: ExtensionHostView;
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
  contextRole?(packageId: string): AuthorityRole;
  contextPriority?(packageId: string): number;
  /** An explicit shared slot allows otherwise independent sources to replace one another. */
  contextSlot?(packageId: string, fragmentId: string): string | undefined;
  audience?: AudienceScope;
}

export interface BoundTool extends KernelDispatchedTool {
  entry: FacetRegistration<AgentToolProvider>;
}

export interface AgentOptions extends Omit<KernelAgentOptions, "stepCompiler"> {
  bindings?: AgentBindings;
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
        selected.includes(entry.packageId) && allowedContext(bindings, entry, bindings.audience ?? "only_owner")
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
  for (const entry of bindings.host.listFacets(agentToolProviderFacet)) {
    for (const tool of entry.implementation.tools) {
      if (
        tool.resultTaint &&
        (!taintByTool.has(tool.name) || taintRank(tool.resultTaint) > taintRank(taintByTool.get(tool.name)!))
      ) {
        taintByTool.set(tool.name, tool.resultTaint);
      }
    }
  }
  for (const round of rounds) {
    for (const receipt of round.receipts) {
      const produced = taintByTool.get(receipt.call.name);
      if (produced && taintRank(produced) > taintRank(active)) {
        active = produced;
      }
    }
  }
  return active;
}

function bindTools(
  bindings?: AgentBindings,
  activeTurnTaint: TaintLevel = "trusted_owner",
  step = 0,
  priorRounds: readonly AgentRound[] = [],
  onArtifactOffloaded?: (callId: string, artifactId: string, byteLength: number) => void
) {
  const tools = new Map<string, BoundTool>();
  if (!bindings) return tools;
  const manuals = selectedManuals(bindings);
  const audience = bindings.audience ?? "only_owner";
  const stepCallCounter = new Map<string, number>();

  const allowed = (packageId: string, tool: AgentToolDefinition) =>
    bindings.allowsTool?.(packageId, tool.name, {
      capabilityRisk: tool.capabilityRisk,
      resultTaint: tool.resultTaint,
      activeTurnTaint
    }) === true &&
    (bindings.audience ?? "only_owner") === audience &&
    bindings.host.allowsAudienceScope(packageId, audience, agentToolProviderFacet.id) &&
    manuals.every(
      (entry) =>
        bindings.host.listFacets(agentSkillManualFacet).includes(entry) &&
        (!entry.implementation.allowedTools || entry.implementation.allowedTools.includes(tool.name))
    );

  const add = (entry: BoundTool["entry"], tool: AgentToolDefinition, mounted: () => boolean) => {
    const { name } = tool;
    if (!allowed(entry.packageId, tool)) return;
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

    const checkApproval = async (call: AgentToolCall, currentStep: number): Promise<ToolPreExecutionCheckResult> => {
      const guards = sortFacetsByPriority(bindings.host.listFacets(agentExecutionGuardFacet)).filter((g) =>
        bindings.host.allowsAudienceScope(g.packageId, audience, g.facetId)
      );
      for (const guardEntry of guards) {
        if (!guardEntry.implementation.beforeToolCall) continue;
        const decision = await bindings.host.invokeFacetAsync(guardEntry, (guard) =>
          guard.beforeToolCall!({
            step: currentStep,
            call,
            priorRounds,
            audience,
            activeTurnTaint
          })
        );
        if (decision?.action === "suspend_for_approval") {
          return { kind: "suspend_for_approval", reason: decision.reason };
        }
      }
      if (bindings.checkToolApproval) {
        const verdict = await bindings.checkToolApproval(entry.packageId, call, {
          capabilityRisk: tool.capabilityRisk,
          resultTaint: tool.resultTaint,
          activeTurnTaint
        });
        if (verdict.decision === "suspend_for_approval") {
          return {
            kind: "suspend_for_approval",
            reason: verdict.reason ?? `Tool ${name} requires owner approval`
          };
        }
      }
      if (tool.requiresApproval) {
        return { kind: "suspend_for_approval", reason: `Tool ${name} requires explicit approval` };
      }
      return { kind: "allow" };
    };

    const definition: AgentToolDefinition = {
      name,
      description: tool.description,
      ...(tool.capabilityRisk ? { capabilityRisk: tool.capabilityRisk } : {}),
      ...(tool.resultTaint ? { resultTaint: tool.resultTaint } : {}),
      ...(tool.concurrencySafe !== undefined ? { concurrencySafe: tool.concurrencySafe } : {}),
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
        for (const guardEntry of guards) {
          if (!guardEntry.implementation.beforeToolCall) continue;
          const decision = await bindings.host.invokeFacetAsync(guardEntry, (guard) =>
            guard.beforeToolCall!({
              step,
              call,
              priorRounds,
              audience,
              activeTurnTaint
            })
          );
          if (decision?.action === "block") {
            return {
              status: "failed",
              error: `EXECUTION_GUARD_BLOCKED:${decision.reason}`
            };
          }
        }

        const callOrdinal = stepCallCounter.get(name) ?? 0;
        stepCallCounter.set(name, callOrdinal + 1);

        const effectiveRisk: CapabilityRisk = tool.capabilityRisk ?? "high_side_effect_privileged";
        const useIdempotency = Boolean(
          bindings.idempotencyLedger && bindings.idempotencyScopeId && effectiveRisk !== "read_only_safe"
        );
        let computedKey: ReturnType<typeof computeToolIdempotencyKey> | undefined;
        if (useIdempotency) {
          computedKey = computeToolIdempotencyKey(bindings.idempotencyScopeId!, name, call.input, {
            stepIndex: step,
            callOrdinal
          });
          const replayed = bindings.idempotencyLedger!.lookupAndCountReplay(computedKey.idempotencyKey);
          if (replayed) {
            return replayed.result;
          }
        }

        let out = await rawExecute(call, sig, ctx);

        for (const guardEntry of guards) {
          if (!guardEntry.implementation.afterToolCall) continue;
          const modified = await bindings.host.invokeFacetAsync(guardEntry, (guard) =>
            guard.afterToolCall!({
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

        if (useIdempotency && computedKey && out.status === "verified") {
          bindings.idempotencyLedger!.set({
            idempotencyKey: computedKey.idempotencyKey,
            scopeId: bindings.idempotencyScopeId!,
            stepIndex: computedKey.stepIndex,
            callOrdinal: computedKey.callOrdinal,
            toolName: name,
            inputHash: computedKey.inputHash,
            result: out,
            recordedAtStep: step
          });
        }
        return out;
      },
      project: (value) => {
        const material = rawProject(value);
        if (!bindings.artifactStore) return material;
        const wrapped = offloadOversizedToolProjection(
          `step_${step}_${name}`,
          name,
          { status: "verified", value: material },
          bindings.artifactStore,
          bindings.artifactOffloadOptions
        );
        if (wrapped.offloaded) {
          onArtifactOffloaded?.(`step_${step}_${name}`, wrapped.offloaded.artifactId, wrapped.offloaded.byteLength);
          return wrapped.projected.status === "failed" ? material : wrapped.projected.value;
        }
        return material;
      }
    };
    tools.set(name, {
      entry,
      definition,
      live: () => mounted() && allowed(entry.packageId, tool),
      lease: () => bindings.host.leaseFacet(entry),
      checkApproval,
      isConcurrencySafe: () =>
        tool.concurrencySafe !== undefined ? tool.concurrencySafe : tool.capabilityRisk === "read_only_safe"
    });
  };
  for (const entry of bindings.host.listFacets(agentToolProviderFacet)) {
    for (const tool of entry.implementation.tools) {
      add(entry, tool, () => bindings.host.listFacets(agentToolProviderFacet).includes(entry));
    }
  }
  return tools;
}

interface Candidate extends AgentContextFragment {
  source: string;
  role: AuthorityRole;
  slot?: string;
  entry?: FacetRegistration<AgentContextContributor | AgentSkillManual>;
  mounted?: () => boolean;
}

const allowedContext = (bindings: AgentBindings, entry: FacetRegistration<unknown>, audience: AudienceScope) =>
  bindings.host.allowsAudienceScope(entry.packageId, audience, entry.facetId) &&
  bindings.allowsContext?.(entry.packageId, audience) !== false;

async function collectContext(
  inputs: readonly AgentPromptInput[],
  step: number,
  signal: AbortSignal,
  bindings?: AgentBindings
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
    candidates.push({
      id: manual.id,
      source: entry.packageId,
      version: String(entry.generation),
      role: "untrusted_observation",
      content: manual.instructions,
      entry,
      mounted: () =>
        bindings.manualPackageIds?.includes(entry.packageId) === true &&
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
          result = await abortable(() => implementation.contribute({ step, audience, signal: combined }), combined);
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
        audience: item.audience,
        ...(item.provenanceRefs ? { provenanceRefs: item.provenanceRefs } : {}),
        role: "untrusted_observation",
        source: entry.packageId,
        entry,
        mounted: () => bindings.host.listFacets(agentContextContributorFacet).includes(entry)
      });
    }
  }
  return candidates;
}

export async function assembleAgentStep(options: {
  stepId: string;
  step: number;
  signal: AbortSignal;
  inputs: readonly AgentPromptInput[];
  rounds: readonly AgentRound[];
  bindings?: AgentBindings;
  contextBudgetChars?: number;
  profile?: AgentOutputProfile;
  modelId?: string;
  projections?: AgentStepManifest["projections"];
  model: KernelSelectedModel;
  disableTools?: boolean;
  onArtifactOffloaded?: (callId: string, artifactId: string, byteLength: number) => void;
}) {
  const { stepId, step, signal, inputs, profile, model, bindings } = options;
  if (profile?.schema && !model.adapter.capabilities?.structuredOutput) {
    throw new Error("Adapter does not support structured output");
  }

  let effectiveRounds = structuredClone(options.rounds);
  let compactedSummaryInput: Candidate | undefined;
  let compactedRoundCount = 0;

  if (bindings?.maxHistoryCharsBeforeCompaction !== undefined && effectiveRounds.length > 0) {
    const compacted = await runContextCompactionIfNeeded({
      rounds: effectiveRounds,
      maxHistoryChars: bindings.maxHistoryCharsBeforeCompaction,
      keepRecentRounds: bindings.keepRecentRoundsOnCompaction,
      host: bindings.host,
      audience: bindings.audience,
      signal
    });
    if (compacted.compactedRoundCount > 0) {
      effectiveRounds = [...compacted.retainedRounds];
      compactedRoundCount = compacted.compactedRoundCount;
      compactedSummaryInput = {
        id: `compacted_checkpoint_${step}`,
        source: "agent.context_compactor",
        version: String(step),
        role: "untrusted_observation",
        content: compacted.summaryText
      };
    }
  }

  const candidates = await collectContext(inputs, step, signal, bindings);
  if (compactedSummaryInput) {
    candidates.push(compactedSummaryInput);
  }
  const audience = bindings?.audience ?? "only_owner";
  for (const part of candidates) {
    if (part.entry && bindings) {
      part.role = AuthorityRoleSchema.parse(bindings.contextRole?.(part.source) ?? "untrusted_observation");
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

  const messages: AgentRequestMessage[] = [];
  const promptInputs: AgentPromptInput[] = [];
  for (const entry of orderedIncluded) {
    fragments[entry.candidateIndex]!.messageIndex = messages.length;
    messages.push({ role: entry.role, content: entry.content });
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

  for (const round of effectiveRounds) {
    messages.push({ role: "assistant", content: round.text, calls: round.receipts.map((receipt) => receipt.call) });
    for (const { call, result } of round.receipts) {
      messages.push({ role: "tool", callId: call.id, name: call.name, result });
    }
  }
  const activeTurnTaint = resolveTurnActiveTaint(bindings, options.rounds);
  const bound =
    !options.disableTools && model.adapter.capabilities?.tools
      ? bindTools(bindings, activeTurnTaint, step, options.rounds, options.onArtifactOffloaded)
      : new Map<string, BoundTool>();
  const tools = [...bound.values()].map(({ definition }) => ({
    name: definition.name,
    description: definition.description,
    inputSchema: structuredClone(definition.inputSchema.jsonSchema)
  }));
  const output =
    profile &&
    (tools.length > 0 && profile.schema
      ? undefined
      : { id: profile.id, version: profile.version, ...(profile.schema && { schema: structuredClone(profile.schema) }) });

  const invariantPrefixMessages = messages.filter(
    (m) => m.role === "system_invariant" || m.role === "developer_frame"
  );
  const prefixFingerprint = fingerprintContent(
    JSON.stringify({ invariantPrefixMessages, tools })
  );
  const contextProvenance = collectStepContextProvenance(promptInputs, options.rounds);

  const manifest: AgentStepManifest = {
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
    if ((bindings?.audience ?? "only_owner") !== audience || [...bound.values()].some((tool) => !tool.live())) {
      return false;
    }
    return candidates.every(
      (part, index) =>
        !part.entry ||
        fragments[index]?.messageIndex === undefined ||
        (permitted(part) &&
          (bindings?.contextRole?.(part.source) ?? "untrusted_observation") === part.role &&
          bindings?.contextSlot?.(part.source, part.id) === part.slot)
    );
  };
  return {
    request,
    bound,
    canSend,
    ...(compactedRoundCount > 0
      ? { compactedRounds: effectiveRounds, compactedRoundCount }
      : {})
  };
}

export type ContextAssemblyManifest = AgentStepManifest;
export class ContextAssemblyCompiler {
  compile = assembleAgentStep;

  async preview(options: AgentOptions) {
    const model = selectAgentModel(options.bindings, options.adapter);
    const { request } = await this.compile({
      inputs: options.inputs,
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
  const bindings = options.bindings;
  const compiler = new ContextAssemblyCompiler();
  return runKernelAgentTurn({
    ...options,
    audience: bindings.audience,
    stepCompiler: {
      selectModel: (direct) => selectAgentModel(bindings, direct),
      compile: (stepOptions) =>
        compiler.compile({
          ...stepOptions,
          bindings,
          onArtifactOffloaded: (callId, artifactId, byteLength) => {
            options.onLifecycleEvent?.({
              kind: "artifact_offloaded",
              runId: options.runId ?? stepOptions.stepId.split("/")[0] ?? "run",
              step: stepOptions.step,
              callId,
              artifactId,
              byteLength
            });
          }
        })
    }
  });
}

export async function resumeAgentTurn(
  checkpoint: SuspendedTurnCheckpoint,
  decision: ApprovalResumeDecision,
  options: Omit<AgentOptions, "inputs" | "runId">
): Promise<AgentRunResult> {
  if (!options.bindings) {
    return resumeKernelAgentTurn(checkpoint, decision, options);
  }
  const bindings = options.bindings;
  const compiler = new ContextAssemblyCompiler();
  return resumeKernelAgentTurn(checkpoint, decision, {
    ...options,
    audience: bindings.audience,
    stepCompiler: {
      selectModel: (direct) => selectAgentModel(bindings, direct),
      compile: (stepOptions) =>
        compiler.compile({
          ...stepOptions,
          bindings,
          onArtifactOffloaded: (callId, artifactId, byteLength) => {
            options.onLifecycleEvent?.({
              kind: "artifact_offloaded",
              runId: checkpoint.runId,
              step: stepOptions.step,
              callId,
              artifactId,
              byteLength
            });
          }
        })
    }
  });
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
