import { SuspendedTurnCheckpointFormatError, SuspendedTurnDependencyError } from "@ai0/agent-runtime";
import { type ApprovalResumeDecision, type AudienceScope, type SensorModality, type SubagentMailboxResponse, type VenueType } from "@ai0/protocol";
import { GOLDEN_REGRESSION_SCENARIO_V1, runScenarioPlaybook } from "./scenario-runner.js";
import { type DaemonAdminHandlers, bodyOf, finite, selected, targetMode, listRollbackSnapshots } from "./admin-handler-context.js";
import { activeApprovalInstanceId, listPendingApprovals } from "./pending-approvals.js";
import { advanceSandboxClock } from "./sandbox-state.js";

const ownerSubagentTools = new Set([
  "agent.delegate_subagent", "agent.spawn_background_subagent", "agent.check_subagents",
  "agent.send_subagent_message", "agent.cancel_subagent"
]);

export function createRuntimeAdminHandlers(): DaemonAdminHandlers {
  return {
    "runtime.agent": async (runtime, request, context) => {
      const body = bodyOf(request.body);
      if (
        typeof body.text !== "string" ||
        !body.text.trim() ||
        (body.sessionId !== undefined && (typeof body.sessionId !== "string" || !body.sessionId.trim() || body.sessionId.length > 256)) ||
        (body.modelPackageId !== undefined && (typeof body.modelPackageId !== "string" || !body.modelPackageId))
      ) {
        return { status: 400, body: { error: "INVALID_AGENT_REQUEST" } };
      }
      return runtime.runAgent({
        mode: targetMode(context.target_instance),
        ownerSessionId: typeof body.sessionId === "string" ? body.sessionId.trim() : "session:admin",
        inputs: [{ source: "admin.owner", role: "user", content: body.text }],
        signal: request.signal ?? new AbortController().signal,
        bindings: {
          modelPackageId: body.modelPackageId as string | undefined,
          allowsTool: (packageId, name, meta) => packageId === "runtime.intrinsic" && ownerSubagentTools.has(name) &&
            (meta.capabilityRisk === "read_only_safe" || meta.activeTurnTaint === "trusted_owner")
        }
      });
    },
    "runtime.subagents": (runtime, request, context) => {
      const sessionId = request.query?.sessionId?.trim();
      if (!sessionId || sessionId.length > 256) return { status: 400, body: { error: "INVALID_SESSION_ID" } };
      const { agent } = runtime.selectTarget(targetMode(context.target_instance));
      const scope = agent.createToolScope({ sessionId, principalId: "owner:local", principalTrust: "owner_verified", audience: "only_owner" });
      return { sessionId, subagents: agent.listBackgroundSubagents(scope) } satisfies SubagentMailboxResponse;
    },
    "runtime.approvalDecision": async (runtime, request, context) => {
      const raw = bodyOf(request.body);
      if (raw.action !== "approve" && raw.action !== "reject") {
        return { status: 400, body: { error: "INVALID_APPROVAL_DECISION" } };
      }
      const decision: ApprovalResumeDecision =
        raw.action === "approve"
          ? {
              action: "approve",
              ...(raw.modifiedInput !== undefined ? { modifiedInput: raw.modifiedInput } : {})
            }
          : {
              action: "reject",
              ...(typeof raw.reason === "string" ? { reason: raw.reason } : {})
            };
      const mode = targetMode(context.target_instance);
      const instanceId = request.query?.instanceId;
      if (instanceId !== undefined && instanceId !== activeApprovalInstanceId(runtime)) {
        return { status: 404, body: { error: "INSTANCE_NOT_ACTIVE" } };
      }
      const checkpointId = context.params.checkpointId ?? "";
      if (runtime.selectTarget(mode).storage.getSuspendedTurnCheckpointJson(checkpointId) === undefined) {
        return { status: 404, body: { error: "APPROVAL_NOT_FOUND" } };
      }
      try {
        return await runtime.resumeChannelApproval(checkpointId, decision, mode, request.signal);
      } catch (error) {
        if (error instanceof SuspendedTurnCheckpointFormatError || error instanceof SuspendedTurnDependencyError) {
          return { status: 409, body: { error: error.code, message: error.message } };
        }
        throw error;
      }
    },
    "runtime.approvals": listPendingApprovals,
    "runtime.modelRequest": (runtime, _request, context) => {
      return (
        runtime.modelRequests[targetMode(context.target_instance)].read(
          context.params.stepId!
        ) ?? { status: 404, body: { error: "MODEL_REQUEST_NOT_FOUND" } }
      );
    },
    "runtime.traces": (runtime, request, context) => {
      const storage = selected(runtime, context.target_instance).storage;
      return {
        traces: storage.listDecisionTraces(finite(bodyOf(request.body).limit, 100)),
        telemetry_frames: runtime.coordinatorTraces.flatMap((trace) => trace.telemetry).slice(-400),
        admin_frames: runtime.mutableState.telemetryFrames.slice(-200)
      };
    },
    "sessions.collection": (runtime, request, context) => {
      const dag = selected(runtime, context.target_instance).agent.sessionGraph;
      if (request.method === "GET") {
        return { sessions: dag.listSessions() };
      }
      const body = bodyOf(request.body);
      const created = dag.createSession({
        ...(typeof body.sessionId === "string" && body.sessionId.trim() ? { sessionId: body.sessionId.trim() } : {}),
        ...(typeof body.title === "string" ? { title: body.title } : {})
      });
      return { status: 201, body: { session: created } };
    },
    "sessions.fork": (runtime, request, context) => {
      const dag = selected(runtime, context.target_instance).agent.sessionGraph;
      const body = bodyOf(request.body);
      const sourceSessionId = context.params.sessionId ?? "";
      const forked = dag.forkSession({
        sourceSessionId,
        ...(typeof body.fromCheckpointId === "string" ? { fromCheckpointId: body.fromCheckpointId } : {}),
        ...(typeof body.newSessionId === "string" ? { newSessionId: body.newSessionId } : {}),
        ...(typeof body.title === "string" ? { title: body.title } : {})
      });
      return { status: 201, body: { session: forked } };
    },
    "sessions.rewind": (runtime, request, context) => {
      const dag = selected(runtime, context.target_instance).agent.sessionGraph;
      const body = bodyOf(request.body);
      const sessionId = context.params.sessionId ?? "";
      const targetCheckpointId = typeof body.checkpointId === "string" ? body.checkpointId : null;
      const rewound = dag.rewindSession(sessionId, targetCheckpointId);
      return { session: rewound };
    },
    "clock.advance": (runtime, request) => {
      const body = bodyOf(request.body);
      const duration =
        body.duration_ms !== undefined ? finite(body.duration_ms, 0) : finite(body.hours, 0) * 3_600_000;
      const virtual_ts_ms = advanceSandboxClock(
        runtime.sandboxClock,
        runtime.sandboxStorage,
        duration,
        body.mode === "hibernation" ? "hibernation" : "active_unattended"
      );
      runtime.mutableState.virtualOffsetHours = (virtual_ts_ms - runtime.virtualClock.nowMs()) / 3_600_000;
      return { virtual_ts_ms, virtual_offset_hours: runtime.mutableState.virtualOffsetHours };
    },
    "sandbox.fork": (runtime, request) => {
      const body = bodyOf(request.body);
      const forkId = String(body.fork_id ?? body.fork_label ?? `console-${Date.now()}`);
      const fork = runtime.instanceArchiveManager.forkSandboxInstance(forkId, {
        ...(typeof body.target_dir === "string" ? { targetDir: body.target_dir } : {}),
        ...(typeof body.source_snapshot_id === "string" ? { snapshotId: body.source_snapshot_id } : {})
      });
      runtime.mutableState.sandboxForks.set(fork.target_instance, fork.storage);
      return { target_instance: fork.target_instance, instance_dir: fork.instanceDirPath };
    },
    "sandbox.inject": async (runtime, request) => {
      const body = bodyOf(request.body);
      const perception = bodyOf(body.perception ?? body);
      const text = String(perception.summary_text ?? perception.text ?? "");
      const now = runtime.sandboxClock.nowMs();
      const eventId = String(perception.event_id ?? `evt_sandbox_${now}_${runtime.mutableState.telemetryFrames.length}`);
      const venue = (perception.venue_type ?? "private_1on1") as VenueType;
      const audience = (perception.audience_scope ?? "only_owner") as AudienceScope;
      const modality = (perception.modality ?? "text") as SensorModality;
      return runtime.handleChannelTurn(
        {
          mode: "sandbox",
          text,
          principalId: audience === "only_owner" ? "owner:local" : "sandbox:operator",
          channel_id: String(perception.channel_id ?? "sandbox.channel.default"),
          venue_type: venue,
          audience_scope: audience,
          modality
        },
        { eventId }
      );
    },
    "sandbox.scenarios.run": () => runScenarioPlaybook(GOLDEN_REGRESSION_SCENARIO_V1),
    "system.snapshots.rollback": async (runtime, request, context) => {
      if (context.target_instance !== "live") {
        return { status: 403, body: { error: "LIVE_SOVEREIGNTY_FENCE_VIOLATION" } };
      }
      const manager = runtime.instanceArchiveManager;
      const storage = runtime.storage;
      const snapshots = await listRollbackSnapshots(manager);
      if (request.method === "GET") return { snapshot_ids: snapshots };
      const body = bodyOf(request.body);
      if (body.snapshot_id !== undefined && typeof body.snapshot_id !== "string") {
        return { status: 400, body: { error: "INVALID_SNAPSHOT_ID" } };
      }
      const requested = typeof body.snapshot_id === "string" ? body.snapshot_id : undefined;
      if (requested !== undefined && !snapshots.includes(requested)) {
        return { status: 404, body: { error: "SNAPSHOT_NOT_FOUND" } };
      }
      if (runtime.mutableState.rollbackInProgress || manager !== runtime.instanceArchiveManager || storage !== runtime.storage) {
        return { status: 409, body: { error: "SNAPSHOT_ROLLBACK_CONFLICT" } };
      }
      runtime.mutableState.rollbackInProgress = true;
      try {
        const safety = manager.createSnapshot(`pre-rollback-${Date.now()}`);
        const snapshotId = requested ?? safety.id;
        runtime.beginLiveRollback();
        storage.close();
        const now = runtime.virtualClock.nowMs();
        const mode =
          body.mode === "audit_bridge" || body.mode === "dream_bridge"
            ? "audit_bridge"
            : body.mode === "meta_reconciled"
              ? "meta_reconciled"
              : "silent_hard";
        try {
          const restored = await manager.rollbackToSnapshot(snapshotId, mode, now);
          runtime.replaceLiveStorage(restored);
          return { rolled_back_to: snapshotId, safety_snapshot: safety, pragma_status: restored.getTablePragmaStatus() };
        } catch (error) {
          const restored = await manager.rollbackToSnapshot(safety.id, "silent_hard", now);
          runtime.replaceLiveStorage(restored);
          throw error;
        }
      } finally {
        runtime.mutableState.rollbackInProgress = false;
      }
    },
    "system.policyAudit": (runtime, request, context) => {
      const body = bodyOf(request.body);
      const storage = selected(runtime, context.target_instance).storage;
      const incremented =
        request.method === "POST" && body.increment_policy_intervention === true
          ? storage.incrementPolicyInterventionCount(
              String(body.year_month ?? new Date().toISOString().slice(0, 7))
            )
          : undefined;
      return {
        metrics: storage.getPolicyAuditMetrics(),
        pragma_status: storage.getTablePragmaStatus(),
        incremented
      };
    }
  };
}
