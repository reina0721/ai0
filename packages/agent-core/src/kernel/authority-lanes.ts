import { createHash } from "node:crypto";
import {
  AgentPromptInputSchema,
  extractMessageText,
  measureMessageContentChars,
  serializeMessageContentForFingerprint,
  sliceMessageContentToBudget,
  type AgentContextFragment,
  type AgentContextProvenanceStamp,
  type AgentFragmentTrace,
  type AgentMessageContent,
  type AgentOutputProfile,
  type AgentPromptInput,
  type AgentReplayTurn,
  type AgentRequestMessage,
  type AgentRound,
  type AgentStepManifest,
  type AgentToolAdvertisement,
  type AudienceScope,
  type AuthorityRole,
  type PreparedAgentRequest
} from "@kernelbrand/protocol";

export function fingerprintContent(value: string | AgentMessageContent) {
  const serialized = typeof value === "string" ? value : serializeMessageContentForFingerprint(value);
  return createHash("sha256").update(serialized).digest("hex");
}

export function projectPromptInputs(inputs: readonly Pick<AgentPromptInput, "role" | "content">[]) {
  return {
    system: inputs.filter((input) => input.role === "system_invariant").map((input) => extractMessageText(input.content)),
    developer: inputs.filter((input) => input.role === "developer_frame").map((input) => extractMessageText(input.content)),
    users: inputs.filter((input) => input.role === "user").map((input) => extractMessageText(input.content)),
    observations: inputs
      .filter((input) => input.role === "untrusted_observation")
      .map((input) => ({ content: extractMessageText(input.content) }))
  };
}

export function collectStepContextProvenance(
  includedInputs: readonly Pick<AgentContextFragment, "provenanceRefs">[],
  rounds: readonly AgentRound[]
): AgentContextProvenanceStamp {
  const memoryIds = new Set<string>();
  const eventIds = new Set<string>();
  const toolCallIds = new Set<string>();
  for (const inp of includedInputs) {
    for (const id of inp.provenanceRefs?.memoryIds ?? []) memoryIds.add(id);
    for (const id of inp.provenanceRefs?.eventIds ?? []) eventIds.add(id);
    for (const id of inp.provenanceRefs?.toolCallIds ?? []) toolCallIds.add(id);
  }
  for (const round of rounds) {
    for (const rec of round.receipts) {
      toolCallIds.add(rec.call.id);
      if (rec.result.status === "failed") continue;
      for (const id of rec.result.provenanceRefs?.memoryIds ?? []) memoryIds.add(id);
      for (const id of rec.result.provenanceRefs?.eventIds ?? []) eventIds.add(id);
    }
  }
  return {
    memoryIds: [...memoryIds],
    eventIds: [...eventIds],
    toolCallIds: [...toolCallIds]
  };
}

const LANE_ORDER_PRIORITY: Readonly<Record<AuthorityRole, number>> = {
  system_invariant: 0,
  developer_frame: 1,
  untrusted_observation: 2,
  user: 3
};

/**
 * Canonical prefix-cache ordering:
 * Keeps `system_invariant` and `developer_frame` strictly anchored at the prefix before dynamic observations/user turns,
 * preserving relative order within each authority lane so provider KV prompt caches remain 100% stable across steps.
 */
export function orderMessagesForPrefixStability<T extends { role: AuthorityRole }>(items: readonly T[]): T[] {
  return items
    .map((item, idx) => ({ item, idx }))
    .sort((a, b) => LANE_ORDER_PRIORITY[a.item.role] - LANE_ORDER_PRIORITY[b.item.role] || a.idx - b.idx)
    .map(({ item }) => item);
}

export function appendAgentRounds(messages: AgentRequestMessage[], rounds: readonly AgentRound[]) {
  for (const round of rounds) {
    messages.push({ role: "assistant", content: round.text, calls: round.receipts.map(receipt => receipt.call) });
    for (const { call, result } of round.receipts) {
      messages.push({ role: "tool", callId: call.id, name: call.name, result });
    }
  }
}

export function appendAgentHistory(messages: AgentRequestMessage[], history: readonly AgentReplayTurn[]) {
  for (const turn of history) {
    if (turn.user !== undefined) messages.push({ role: turn.userRole ?? "untrusted_observation", content: turn.user });
    appendAgentRounds(messages, turn.rounds.filter(round => round.text || round.receipts.length));
  }
}

interface IncludedFragment {
  candidateIndex: number;
  role: AuthorityRole;
  content: AgentMessageContent;
  part: Pick<AgentPromptInput, "role" | "source" | "placement" | "enteredModelStep">;
}

interface StepContextCandidate extends Pick<AgentPromptInput, "role" | "placement" | "content"> {
  readonly source: string;
  readonly id: string;
  readonly version: string;
  readonly maxChars?: number;
}

type ExcludedFragmentReason = "audience" | "replaced" | "revoked";

export function optionalPromptGroup(part: Pick<AgentPromptInput, "placement" | "role">) {
  return part.role === "system_invariant" ? undefined : part.placement?.trimGroup;
}

/** Reserve the prompt's invariant and ordinary context before considering complete optional groups. */
export function stageStepContext<T extends StepContextCandidate>(
  candidates: readonly T[],
  exclude: (part: T) => ExcludedFragmentReason | undefined,
  contextBudgetChars?: number
) {
  let budget = contextBudgetChars ?? Infinity;
  if (contextBudgetChars !== undefined && (!Number.isSafeInteger(budget) || budget < 0)) {
    throw new RangeError("Invalid context budget");
  }
  const reasons = candidates.map(exclude);
  const sizes = candidates.map(part => measureMessageContentChars(part.content));
  const groups = new Map<string, { indexes: number[]; cost: number; priority: number; available: boolean }>();
  const fitted = new Map<number, AgentMessageContent>();
  for (const [index, part] of candidates.entries()) {
    const size = sizes[index]!;
    if (part.role === "system_invariant" && !reasons[index]) {
      if ((part.maxChars ?? Infinity) < size || budget < size) throw new RangeError("System invariants exceed context budget");
      budget -= size;
      fitted.set(index, part.content);
    }
    const groupId = optionalPromptGroup(part);
    if (!groupId || reasons[index] === "replaced") continue;
    const priority = part.placement?.trimPriority ?? 0;
    const group = groups.get(groupId) ?? { indexes: [], cost: 0, priority, available: true };
    group.indexes.push(index);
    group.cost += size;
    group.priority = Math.min(group.priority, priority);
    if (reasons[index] || (part.maxChars ?? Infinity) < size) group.available = false;
    groups.set(groupId, group);
  }
  for (const [index, part] of candidates.entries()) {
    if (reasons[index] || part.role === "system_invariant" || optionalPromptGroup(part)) continue;
    if (budget === 0 && sizes[index]! > 0) continue;
    const content = sliceMessageContentToBudget(part.content, Math.min(budget, part.maxChars ?? Infinity));
    budget -= measureMessageContentChars(content);
    fitted.set(index, content);
  }
  for (const group of [...groups.values()].sort((a, b) => b.priority - a.priority)) {
    if (!group.available || group.cost > budget) continue;
    budget -= group.cost;
    for (const index of group.indexes) fitted.set(index, candidates[index]!.content);
  }

  const staged: Array<{ candidateIndex: number; part: T; content: AgentMessageContent; chars: number }> = [];
  const fragments = candidates.map((part, index): AgentFragmentTrace => {
    const originalChars = sizes[index]!;
    const content = fitted.get(index);
    const chars = content === undefined ? 0 : measureMessageContentChars(content);
    if (content !== undefined) staged.push({ candidateIndex: index, part, content, chars });
    return {
      source: part.source,
      sourceKind: "input",
      id: part.id,
      version: part.version,
      role: part.role,
      chars,
      reason: reasons[index] ?? (content === undefined ? "budget" : chars < originalChars ? "trimmed" : "included"),
      originalChars,
      maxChars: part.maxChars,
      fingerprint: fingerprintContent(part.content),
      ...(content === undefined ? {} : { sentFingerprint: fingerprintContent(content) })
    };
  });
  return {
    fragments,
    ordered: orderMessagesForPrefixStability(staged.map(entry => ({ ...entry, role: entry.part.role })))
  };
}

export function selectStepContext<T extends IncludedFragment & { chars: number }>(
  ordered: readonly T[], fragments: AgentFragmentTrace[], removedGroups?: ReadonlySet<string>
) {
  const kept = removedGroups?.size
    ? ordered.filter(entry => !removedGroups.has(optionalPromptGroup(entry.part) ?? ""))
    : ordered;
  const groups = new Set(kept.map(entry => optionalPromptGroup(entry.part)));
  return kept.filter(entry => {
    const condition = entry.part.placement?.omitWhenIncluded;
    if (entry.part.role === "system_invariant" || !condition?.length) return true;
    const fragment = fragments[entry.candidateIndex]!;
    if (condition.some(group => groups.has(group))) {
      delete fragment.messageIndex;
      delete fragment.sentFingerprint;
      fragment.reason = "replaced";
      fragment.chars = 0;
      return false;
    }
    if (fragment.reason === "replaced") fragment.sentFingerprint = fingerprintContent(entry.content);
    fragment.reason = entry.chars < (fragment.originalChars ?? entry.chars) ? "trimmed" : "included";
    fragment.chars = entry.chars;
    return true;
  });
}

/** Place host-supplied reference material without turning it into a persisted user turn. */
export function renderStepMessages(
  entries: readonly IncludedFragment[], fragments: AgentFragmentTrace[], history: readonly AgentReplayTurn[],
  rounds: readonly AgentRound[], step: number, summary?: string
): AgentRequestMessage[] {
  const messages: AgentRequestMessage[] = [];
  const append = (entry: IncludedFragment) => {
    fragments[entry.candidateIndex]!.messageIndex = messages.length;
    const speaker = entry.part.placement?.speaker;
    if (speaker === "assistant") messages.push({ role: "assistant", content: extractMessageText(entry.content), calls: [], authoredReference: true });
    else messages.push({ role: speaker ?? entry.role, content: entry.content });
  };
  const positioned = entries.filter(e => e.part.placement).sort((a, b) => a.candidateIndex - b.candidateIndex);
  const ordinary = entries.filter(e => !e.part.placement);
  const interjections = ordinary.filter(({part}) => part.source === "runtime.owner_steer" || part.source === "runtime.context_injection" ||
    (part.source === "agent.subagent_mailbox" && part.role === "user"));
  const body = ordinary.filter(e => !interjections.includes(e));
  body.filter(e => e.role === "system_invariant" || e.role === "developer_frame").forEach(append);
  positioned.filter(e => e.part.placement!.slot === "context_prefix").forEach(append);
  body.filter(e => e.role === "untrusted_observation").forEach(append);
  positioned.filter(e => e.part.placement!.slot === "before_history").forEach(append);
  if (summary) messages.push({ role: "untrusted_observation", content: summary });

  // Count surface messages. A complete tool batch stays attached to its assistant message.
  const transcript: Array<() => void> = [];
  for (const turn of history) {
    if (turn.user !== undefined) transcript.push(() => messages.push({ role: turn.userRole ?? "untrusted_observation", content: turn.user! }));
    for (const round of turn.rounds) {
      if (round.receipts.length && !round.text && transcript.length) {
        const surface = transcript.pop()!;
        transcript.push(() => { surface(); appendAgentRounds(messages, [round]); });
      } else if (round.text || round.receipts.length) transcript.push(() => appendAgentRounds(messages, [round]));
    }
  }
  for (const entry of body.filter(e => e.role === "user")) transcript.push(() => append(entry));
  const anchors = new Map<number, IncludedFragment[]>();
  for (const entry of positioned.filter(e => e.part.placement!.slot === "history_depth")) {
    const index = Math.max(0, transcript.length - (entry.part.placement!.depth ?? 0));
    const group = anchors.get(index) ?? [];
    group.push(entry);
    anchors.set(index, group);
  }
  for (let index = 0; index <= transcript.length; index++) {
    anchors.get(index)?.forEach(append);
    transcript[index]?.();
  }
  const firstStep = step - rounds.length;
  const boundary = (entry: IncludedFragment) => entry.part.enteredModelStep ?? step;
  const earlier = interjections.filter(entry => boundary(entry) < step);
  earlier.filter(entry => boundary(entry) <= firstStep).forEach(append);
  for (const [index, round] of rounds.entries()) {
    appendAgentRounds(messages, [round]);
    earlier.filter(entry => boundary(entry) === firstStep + index + 1).forEach(append);
  }
  positioned.filter(e => e.part.placement!.slot === "after_turn").forEach(append);
  interjections.filter(entry => boundary(entry) >= step).forEach(append);
  return messages;
}

export interface KernelStepAssemblyInput {
  stepId: string;
  step: number;
  signal: AbortSignal;
  inputs: readonly AgentPromptInput[];
  rounds: readonly AgentRound[];
  history?: readonly AgentReplayTurn[];
  tools?: readonly AgentToolAdvertisement[];
  toolManifest?: AgentStepManifest["tools"];
  audience?: AudienceScope;
  contextBudgetChars?: number;
  profile?: AgentOutputProfile;
  modelIdentity?: { id: string; generation?: number; requestedId?: string };
  projections?: AgentStepManifest["projections"];
}

export function assembleKernelStep(options: KernelStepAssemblyInput): PreparedAgentRequest {
  const { stepId, step, signal, inputs, profile } = options;
  const candidates = inputs.map((input, i) => {
    const value = AgentPromptInputSchema.parse(input);
    return { ...value, id: value.id ?? String(i), source: value.source ?? "input", version: value.version ?? "1" };
  });
  const slot = (part: (typeof candidates)[number]) => JSON.stringify(["input", part.source, part.id, part.role]);
  const winners = new Map(candidates.map((part) => [slot(part), part]));
  const { ordered, fragments } = stageStepContext(candidates,
    part => winners.get(slot(part)) !== part ? "replaced" : undefined, options.contextBudgetChars);
  const included = selectStepContext(ordered, fragments);

  const rounds = structuredClone(options.rounds);
  const messages = renderStepMessages(included, fragments, options.history ?? [], rounds, step);
  const promptInputs = included.map(entry => ({ ...entry.part, content: entry.content }));

  const tools = options.tools ? structuredClone([...options.tools]) : [];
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
  const contextProvenance = collectStepContextProvenance(promptInputs, rounds);

  const manifest: AgentStepManifest = {
    stepId,
    step,
    fragments,
    projections: options.projections && structuredClone(options.projections),
    responseContract: profile?.id ?? "agent.standard_v1",
    model: options.modelIdentity ?? { id: "direct" },
    output,
    contextBudgetChars: options.contextBudgetChars,
    prefixFingerprint,
    contextProvenance,
    tools: options.toolManifest ? structuredClone([...options.toolManifest]) : [],
    fingerprint: fingerprintContent(JSON.stringify({ messages, tools, output }))
  };
  return { step, signal, rounds, messages, tools, output, manifest, prompt: projectPromptInputs(promptInputs) };
}
