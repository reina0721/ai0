import type { CharacterContext } from "@kernelbrand/character-card";
import { sameAgentToolScope, type AgentPromptInput, type AgentStepManifest, type AgentToolScope } from "@kernelbrand/protocol";
import type { ComposedAgentRuntime } from "@kernelbrand/agent-runtime";
import type { InstanceConsoleStudioConfig } from "@kernelbrand/storage";
import type { KernelBrandDaemonRuntime } from "./daemon-runtime.js";

type ChannelStorage = KernelBrandDaemonRuntime["storage"];
type LoreEntry = CharacterContext["lore"][number];
type Placement = NonNullable<AgentPromptInput["placement"]>;
type MatchEvidence = { revisionKey: string; sourceEventIds: string[] };

function savedMatches(payload: string): MatchEvidence[] {
  const matches: unknown = JSON.parse(payload).character_lore_matches;
  return Array.isArray(matches) ? matches.filter((item): item is MatchEvidence =>
    typeof item?.revisionKey === "string" && Array.isArray(item.sourceEventIds) &&
    item.sourceEventIds.every((id: unknown) => typeof id === "string")) : [];
}

/** Only delivered, still-visible matches on this session branch participate in later activation. */
export function characterMatchHistory(agent: ComposedAgentRuntime, scope: AgentToolScope, storage: ChannelStorage,
  visible: (id: string) => boolean) {
  const priorMatches = new Map<string, { count: number; sourceEventIds: string[] }>();
  let assistantCount = 0;
  if (!agent.sessionGraph.getSession(scope.sessionId)) return { priorMatches, assistantCount };
  const counted = new Set<string>();
  for (const node of agent.sessionGraph.getCheckpointLineage(scope.sessionId)) {
    const replay = node.replay;
    if (!replay || !sameAgentToolScope(replay.scope, { ...scope, sessionId: node.sessionId })) continue;
    const id = replay.sourceEventId;
    if (!id || counted.has(id) || !visible(id)) continue;
    const receipt = storage.getDecisionTraceByEvent(id)?.steps.step8_delivery_receipt;
    if (!receipt?.spoken_char_offset) continue;
    counted.add(id);
    assistantCount++;
    if (receipt.status !== "completed") continue;
    const event = storage.getEventById(id);
    for (const match of savedMatches(event!.payload_json)) {
      if (!match.sourceEventIds.every(visible)) continue;
      const prior = priorMatches.get(match.revisionKey) ?? { count: 0, sourceEventIds: [] };
      prior.count++;
      prior.sourceEventIds = [...new Set([...prior.sourceEventIds, id, ...match.sourceEventIds])];
      priorMatches.set(match.revisionKey, prior);
    }
  }
  return { priorMatches, assistantCount };
}

export function recordCharacterMatches(storage: ChannelStorage, eventId: string, projection: CharacterContext,
  steps: readonly AgentStepManifest[]) {
  const sent = new Set(steps.flatMap(step => step.fragments.filter(part =>
    part.source === "character.lore" && part.messageIndex !== undefined && part.reason === "included").map(part => part.id)));
  const hits = projection.lore.filter(hit => hit.naturalMatch && sent.has(hit.revisionKey));
  if (!hits.length) return;
  storage.runInTransaction(() => {
    const event = storage.getEventById(eventId);
    if (!event || event.redacted_at_ts_ms != null) return;
    const saved = new Map(savedMatches(event.payload_json).map(item => [item.revisionKey, item]));
    for (const hit of hits) saved.set(hit.revisionKey, { revisionKey: hit.revisionKey, sourceEventIds: [...hit.sourceEventIds] });
    storage.sqlite.prepare("UPDATE event_log SET payload_json=json_set(payload_json,'$.character_lore_matches',json(?)) WHERE event_id=?")
      .run(JSON.stringify([...saved.values()]), eventId);
  });
}

export function characterPromptInputs(studio: InstanceConsoleStudioConfig["agentStudio"], ctx: CharacterContext): AgentPromptInput[] {
  const inputs: AgentPromptInput[] = [];
  const addLore = (hit: LoreEntry, position: Placement) => {
    inputs.push({ id: hit.revisionKey, source: "character.lore", role: "untrusted_observation",
      content: JSON.stringify({ reference: hit.text, role: hit.role }),
      provenanceRefs: { eventIds: [...hit.sourceEventIds] },
      placement: { ...position, ...(hit.role === "assistant" ? { speaker: "assistant" } : {}),
        trimGroup: hit.revisionKey, trimPriority: hit.ignoreOnMaxContext ? -2 : 1 + Math.max(0, hit.priority) } });
  };
  const prefix = (position: LoreEntry["position"]) => ctx.lore.filter(hit => hit.position === position)
    .forEach(hit => addLore(hit, { slot: "context_prefix" }));
  const suppress = (field: "system_prompt" | "post_history_instructions") =>
    ctx.lore.filter(hit => hit.disablesCharacterPrompt === field).map(hit => hit.revisionKey);
  const omitSystem = suppress("system_prompt");
  const segmented = omitSystem.length > 0 || ctx.lore.some(hit =>
    typeof hit.position === "string" && !["before_char", "after_char"].includes(hit.position));
  prefix("before_char");
  if (segmented) {
    if (studio.displayName) inputs.push({ id: "name", source: "studio.identity", role: "developer_frame",
      content: studio.displayName, placement: { slot: "context_prefix" } });
    for (const id of ["system", "description", "personality", "scenario"] as const) {
      const section = ctx.identitySegments.find(segment => segment.id === id);
      if (id === "description") prefix("before_desc");
      if (section?.text) inputs.push({ id, source: "studio.identity", role: "developer_frame", content: section.text,
        placement: { slot: "context_prefix", ...(id === "system" ? { omitWhenIncluded: omitSystem } : {}) } });
      if (id === "description") prefix("after_desc");
      if (id === "personality" || id === "scenario") prefix(id);
    }
  } else if (studio.coreSystemPrompt) {
    inputs.push({ source: "studio.identity", role: "developer_frame", content: [studio.displayName, studio.coreSystemPrompt].filter(Boolean).join("\n"),
      placement: { slot: "context_prefix" } });
  }
  prefix("after_char");
  for (const hit of ctx.lore) if (typeof hit.position === "object") addLore(hit, { slot: "history_depth", depth: hit.position.depth });
  for (const example of ctx.examples) {
    for (const [i, line] of example.messages.entries()) {
      inputs.push({ id: example.id + "/" + i, source: "character.example", role: "untrusted_observation",
        content: JSON.stringify({ example: line.text, speaker: line.role }),
        placement: { slot: "before_history", ...(line.role === "assistant" ? { speaker: "assistant" } : {}),
          trimGroup: "example:" + example.id, trimPriority: -1 } });
    }
  }
  if (ctx.postHistoryInstructions) inputs.push({
    id: "post_history", source: "character.guidance", role: "user",
    content: JSON.stringify({ character_guidance: ctx.postHistoryInstructions }),
    placement: { slot: "after_turn", omitWhenIncluded: suppress("post_history_instructions") }
  });
  return inputs;
}
