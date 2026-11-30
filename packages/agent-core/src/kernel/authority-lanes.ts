import { createHash } from "node:crypto";
import {
  AgentPromptInputSchema,
  extractMessageText,
  measureMessageContentChars,
  serializeMessageContentForFingerprint,
  sliceMessageContentToBudget,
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
} from "@ai0/protocol";

export function fingerprintContent(value: string | AgentMessageContent) {
  const serialized = typeof value === "string" ? value : serializeMessageContentForFingerprint(value);
  return createHash("sha256").update(serialized).digest("hex");
}

export function projectPromptInputs(inputs: readonly AgentPromptInput[]) {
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
  includedInputs: readonly AgentPromptInput[],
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
  const stagedIncluded: Array<{ candidateIndex: number; part: (typeof candidates)[number]; content: AgentMessageContent; chars: number }> = [];
  const fragments: AgentFragmentTrace[] = [];

  let budget = options.contextBudgetChars ?? Infinity;
  if (options.contextBudgetChars !== undefined && (!Number.isSafeInteger(budget) || budget < 0)) {
    throw new RangeError("Invalid context budget");
  }
  for (const part of winners.values()) {
    if (part.role === "system_invariant") {
      const len = measureMessageContentChars(part.content);
      if (budget < len) throw new RangeError("System invariants exceed context budget");
      budget -= len;
    }
  }

  for (let idx = 0; idx < candidates.length; idx++) {
    const part = candidates[idx]!;
    const origChars = measureMessageContentChars(part.content);
    let reason: AgentFragmentTrace["reason"] = "included";
    let chars = 0;
    let sentContent: AgentMessageContent | undefined;

    if (winners.get(slot(part)) !== part) {
      reason = "replaced";
    } else if (!budget && origChars > 0 && part.role !== "system_invariant") {
      reason = "budget";
    } else {
      sentContent = part.role === "system_invariant" ? part.content : sliceMessageContentToBudget(part.content, budget);
      chars = measureMessageContentChars(sentContent);
      if (chars < origChars) reason = "trimmed";
      if (part.role !== "system_invariant") budget -= chars;
      stagedIncluded.push({ candidateIndex: idx, part, content: sentContent, chars });
    }

    fragments.push({
      source: part.source,
      sourceKind: "input",
      id: part.id,
      version: part.version,
      role: part.role,
      chars,
      reason,
      originalChars: origChars,
      fingerprint: fingerprintContent(part.content),
      ...(sentContent === undefined ? {} : { sentFingerprint: fingerprintContent(sentContent) })
    });
  }

  const orderedIncluded = orderMessagesForPrefixStability(
    stagedIncluded.map((entry) => ({ ...entry, role: entry.part.role }))
  );

  const messages: AgentRequestMessage[] = [];
  const promptInputs: AgentPromptInput[] = [];
  let historyIncluded = false;
  for (const entry of orderedIncluded) {
    if (!historyIncluded && entry.role === "user") {
      appendAgentHistory(messages, options.history ?? []);
      historyIncluded = true;
    }
    const messageIndex = messages.length;
    fragments[entry.candidateIndex]!.messageIndex = messageIndex;
    messages.push({ role: entry.role, content: entry.content });
    promptInputs.push({
      role: entry.role,
      content: entry.content,
      ...(entry.part.provenanceRefs ? { provenanceRefs: entry.part.provenanceRefs } : {})
    });
  }
  if (!historyIncluded) appendAgentHistory(messages, options.history ?? []);

  const rounds = structuredClone(options.rounds);
  appendAgentRounds(messages, rounds);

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
