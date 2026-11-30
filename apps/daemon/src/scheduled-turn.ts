import { createHash } from "node:crypto";
import { sameAgentToolScope, type AgentScheduleRecord, type VenueType } from "@kernelbrand/protocol";
import { readInstanceArchiveConfig } from "@kernelbrand/storage";
import { deriveChannelSessionId } from "./channel-turn.js";
import type { KernelBrandDaemonRuntime } from "./daemon-runtime.js";

function occurrenceId(record: AgentScheduleRecord): string {
  const hash = createHash("sha256").update(JSON.stringify([record.id, record.scheduledAt])).digest("hex");
  return [hash.slice(0, 8), hash.slice(8, 12), hash.slice(12, 16), hash.slice(16, 20), hash.slice(20, 32)].join("-");
}

export async function wakeScheduledTurn(runtime: KernelBrandDaemonRuntime, mode: "live" | "sandbox", record: AgentScheduleRecord, signal: AbortSignal) {
  const { agent, storage, target } = runtime.selectTarget(mode);
  const scope = record.scope;
  if (!runtime.hasActiveInstance || !sameAgentToolScope(scope, agent.createToolScope(scope)) ||
    scope.principalTrust !== "owner_verified" || scope.audience !== "only_owner") throw new Error("Scheduled origin scope is unavailable");
  const turnSignal = AbortSignal.any([signal, runtime.targetSignal(mode)]);
  const id = occurrenceId(record);
  const text = `[Scheduled Task: ${record.title}]\n${record.prompt}`;
  return agent.scheduleSessionFollowup(scope, async () => {
    turnSignal.throwIfAborted();
    const event = storage.getEventById(record.sourceEventId);
    if (!event && record.channelId === "channel.headless") {
      const runId = `schedule:${id}`;
      const branch = agent.sessionGraph.getSession(scope.sessionId);
      if (branch?.channelId !== record.channelId || branch.audienceScope !== scope.audience) throw new Error("Scheduled origin conversation changed");
      if (agent.getSessionReplay(scope).some(turn => turn.sourceEventId === runId)) return { runId: id };
      await runtime.runAgent({ runId, ownerSessionId: scope.sessionId, mode, signal: turnSignal, userText: text,
        inputs: [{ source: "runtime.schedule", role: "untrusted_observation", taint: record.taint, content: text }],
        bindings: { audience: scope.audience, initialTaint: record.taint, modelPackageId: record.modelPackageId, allowsTool: () => false } });
      return { runId: id };
    }
    if (!event || event.redacted_at_ts_ms != null || event.principal_id !== scope.principalId || event.audience_scope !== scope.audience ||
      event.source_channel_id !== record.channelId) throw new Error("Scheduled origin event is unavailable");
    const metadata = JSON.parse(event.payload_json);
    if (metadata.channel_process_redacted) throw new Error("Scheduled origin event was withdrawn");
    const thread = typeof metadata.thread === "string" ? metadata.thread : undefined;
    const sessionKey = thread ?? event.principal_id;
    const instanceId = readInstanceArchiveConfig(runtime.instanceDir).manifest.instance_id;
    if (metadata.session_key !== sessionKey || deriveChannelSessionId(instanceId, target, record.channelId, sessionKey) !== scope.sessionId) {
      throw new Error("Scheduled origin conversation changed");
    }
    const eventId = `evt_channel_${id}`;
    if (storage.getDecisionTraceByEvent(eventId)) return { runId: id };
    await runtime.handleChannelTurn({ mode, channel_id: record.channelId, principalId: scope.principalId, audience_scope: scope.audience,
      venue_type: event.venue_type === "internal_background" ? undefined : event.venue_type as VenueType, thread, text }, {
      eventId, signal: turnSignal, deferDeliveryReceipt: true,
      scheduledOrigin: { taint: record.taint, sourceEventId: record.sourceEventId, scheduleId: record.id },
      replayScheduledEvent: storage.getEventById(eventId) !== undefined
    });
    return { runId: id };
  });
}
