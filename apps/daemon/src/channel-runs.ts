import { PendingExpressionDelivery } from "@ai0/expression-core";
import { ModelContextLimitError, ProviderNotConfiguredError, UpstreamInferenceError } from "@ai0/model-providers";
import { readInstanceArchiveConfig } from "@ai0/storage";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";

import { CHANNEL_PROTOCOL_PATH } from "@ai0/gateway";
import type { Context, Hono } from "hono";

import type {
  AudienceScope,
  AgentSuspensionKind,
  AgentToolScope,
  ChannelRunPresentation,
  ChannelRunProcess,
  ChannelRunStage,
  VerifiableTurnTrace
} from "@ai0/protocol";

import { InstanceNotAwakenedError, type Ai0DaemonRuntime } from "./index.js";
import { ChannelTurnSuspended } from "./channel-turn-contracts.js";
import { deriveChannelSessionId } from "./channel-turn.js";
import { readChannelGreetings } from "./channel-greeting.js";
import { AgentScheduleInputSchema, sameAgentToolScope } from "@ai0/protocol";

type Mode = "live" | "sandbox";
type Target = "live" | "sandbox:console";
type Stage = ChannelRunStage;
type Status =
  | "accepted"
  | "generating"
  | "delivering"
  | "suspended_for_approval"
  | "completed"
  | "interrupted"
  | "cancelled"
  | "held_pending_compliant_channel"
  | "failed";
type Receipt = { status: "completed" | "interrupted"; spokenCharOffset: number };

interface RunStatus extends ChannelRunPresentation {
  requestId: string;
  eventId: string;
  channelId: string;
  targetInstance: Target;
  traceId?: string;
  status: Status;
  stage?: Stage;
  suspensionKind?: AgentSuspensionKind;
  text?: string;
  deliveryFinished?: boolean;
  receipt?: Receipt;
  provider?: { name: string; model: string };
}

interface ActiveRun {
  storage: Ai0DaemonRuntime["storage"];
  principalId?: string;
  audience?: AudienceScope;
  thread?: string;
  toolScope?: AgentToolScope;
  controller: AbortController;
  state: RunStatus;
  trace?: VerifiableTurnTrace;
  sentChars: number;
  startedAt: number;
  settled: Promise<void>;
  settle(): void;
}

interface QueuedSessionRun {
  scope: AgentToolScope;
  state: RunStatus;
  controller: AbortController;
}

interface AuthResult {
  readonly authorized: boolean;
  readonly isOwner: boolean;
  readonly scopedChannelId?: string;
  readonly principalId?: string;
  readonly target?: Mode;
  readonly audience?: AudienceScope;
  readonly pluginId?: string;
}

const EVENT_PREFIX = "evt_channel_";
const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const CHANNEL_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{1,95}$/iu;
const MAX_TEXT_LENGTH = 12_000;

function requestIdOf(value: unknown): string | undefined {
  return typeof value === "string" && ID_PATTERN.test(value) ? value.toLowerCase() : undefined;
}

function parseChannelId(value: unknown): string | undefined {
  return typeof value === "string" && CHANNEL_ID_PATTERN.test(value) ? value : undefined;
}

function extractRequestIdFromEventId(eventId: string): string | undefined {
  if (eventId.startsWith(EVENT_PREFIX)) return requestIdOf(eventId.slice(EVENT_PREFIX.length));
  return undefined;
}

function targetOf(mode: Mode): Target {
  return mode === "sandbox" ? "sandbox:console" : "live";
}

function parseMode(value: unknown, fallback?: Mode): Mode | undefined {
  if (value === "live" || value === "sandbox") return value;
  return value === undefined ? fallback : undefined;
}

function validOffset(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function receiptOf(trace: VerifiableTurnTrace): Receipt | undefined {
  const receipt = trace.steps.step8_delivery_receipt;
  if (receipt?.status !== "interrupted" && receipt?.status !== "completed") return undefined;
  return { status: receipt.status, spokenCharOffset: receipt.spoken_char_offset };
}

function displayedText(trace: VerifiableTurnTrace): string {
  const text = trace.steps.step7_emitted_intent.fallback_text;
  const receipt = receiptOf(trace);
  return receipt?.status === "interrupted" ? Array.from(text).slice(0, receipt.spokenCharOffset).join("") : text;
}

function secureEquals(left: string, right: string): boolean {
  const expected = Buffer.from(left);
  const provided = Buffer.from(right);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

function authenticate(c: Context, runtime: Ai0DaemonRuntime): AuthResult {
  const ownerHeader = c.req.header("x-ai0-owner-token") ?? "";
  const authHeader = c.req.header("authorization") ?? "";
  const bearer = authHeader.match(/^Bearer\s+(.+)$/i)?.[1] ?? "";
  const token = ownerHeader || bearer;
  if (!token) return { authorized: false, isOwner: false };
  if (secureEquals(runtime.ownerMasterToken, token)) {
    return { authorized: true, isOwner: true, principalId: "owner:local" };
  }
  try {
    const claims = runtime.channelGateway.verifyScopedCapabilityToken(token, runtime.ownerMasterToken);
    if (claims.instance_id && claims.instance_id !== readInstanceArchiveConfig(runtime.instanceDir).manifest.instance_id) {
      return { authorized: false, isOwner: false };
    }
    if (claims.plugin_id && claims.generation !== runtime.generation(claims.plugin_id, claims.target)) {
      return { authorized: false, isOwner: false };
    }
    return {
      authorized: true,
      isOwner: false,
      pluginId: claims.plugin_id,
      audience: claims.max_audience_privacy_ceiling,
      principalId: claims.principal_id,
      target: claims.target,
      scopedChannelId: claims.channel_id
    };
  } catch {
    return { authorized: false, isOwner: false };
  }
}

function canReadChannelGreeting(auth: AuthResult, channelId: string): boolean {
  return (channelId === "builtin.webchat" || channelId === "builtin.webchat.default") &&
    auth.principalId === "owner:local" &&
    (auth.isOwner || (auth.pluginId === "builtin.webchat" && auth.audience === "only_owner"));
}

async function readBody(c: Context): Promise<Record<string, unknown>> {
  const value: unknown = await c.req.json().catch(() => undefined);
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function createSseResponse(
  execute: (write: (frame: Record<string, unknown>) => void) => Promise<void>,
  onCancel: () => void
): Response {
  const encoder = new TextEncoder();
  let closed = false;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const write = (frame: Record<string, unknown>) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
        } catch {
          closed = true;
        }
      };

      void (async () => {
        try {
          await execute(write);
        } finally {
          if (!closed) {
            try {
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              controller.close();
            } catch {
              // Ignore stream already closed by client disconnect.
            }
            closed = true;
          }
        }
      })();
    },
    cancel() {
      closed = true;
      onCancel();
    }
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store, no-transform",
      "x-accel-buffering": "no",
      "x-ai0-protocol-stream": "v0"
    }
  });
}

export function registerChannelProtocolRunRoutes(app: Hono, runtime: Ai0DaemonRuntime): void {
  const basePath = CHANNEL_PROTOCOL_PATH;
  const runPaths = (suffix = "") => [basePath + "/runs" + suffix, "/api/channel-runs" + suffix];
  const active = new Map<string, ActiveRun>();
  const queuedSessions = new Map<string, QueuedSessionRun>();
  const storageFor = (mode: Mode) => runtime.selectTarget(mode).storage;
  const runKeyOf = (channelId: string, mode: Mode, id: string) =>
    JSON.stringify([runtime.instanceDir, channelId, mode, id]);

  const resolveChannelId = (auth: AuthResult, explicit?: unknown): string => {
    if (auth.scopedChannelId) return auth.scopedChannelId;
    return parseChannelId(explicit) ?? runtime.fallbackChannelId();
  };

  const findStoredEvent = (channelId: string, mode: Mode, id: string) => {
    const storage = storageFor(mode);
    const direct = storage.getEventById(EVENT_PREFIX + id);
    return direct?.source_channel_id === channelId &&
      direct.redacted_at_ts_ms == null &&
      !JSON.parse(direct.payload_json).channel_process_redacted
      ? direct
      : undefined;
  };

  function accessible(auth: AuthResult, channelId: string, mode: Mode, id: string) {
    if (auth.isOwner) return true;
    const event = findStoredEvent(channelId, mode, id);
    if (!event) {
      const key = runKeyOf(channelId, mode, id);
      const run = active.get(key);
      const queued = queuedSessions.get(key);
      return run ? run.principalId === auth.principalId && run.audience === auth.audience
        : Boolean(queued && queued.scope.principalId === auth.principalId && queued.scope.audience === auth.audience);
    }
    return event.principal_id === (auth.principalId ?? "unknown") && event.audience_scope === auth.audience;
  }

  function ownerOrigin(auth: AuthResult, channelId: string, mode: Mode, id: string) {
    const origin = findStoredEvent(channelId, mode, id);
    if (!origin || origin.principal_id !== auth.principalId || origin.principal_trust !== "owner_verified" || origin.audience_scope !== "only_owner") return;
    const { storage, target, agent } = runtime.selectTarget(mode);
    const metadata = JSON.parse(origin.payload_json) as { thread?: string; session_key?: string };
    const thread = metadata.thread;
    if (thread !== undefined && typeof thread !== "string") return;
    const key = thread ?? origin.principal_id;
    if (metadata.session_key !== key) return;
    const instanceId = readInstanceArchiveConfig(runtime.instanceDir).manifest.instance_id;
    const scope = agent.createToolScope({ sessionId: deriveChannelSessionId(instanceId, target, channelId, key),
      principalId: origin.principal_id, principalTrust: "owner_verified", audience: "only_owner" });
    return { origin, scope, agent, storage, thread };
  }

  function getTrace(channelId: string, mode: Mode, id: string): VerifiableTurnTrace | undefined {
    const event = findStoredEvent(channelId, mode, id);
    if (!event) return undefined;
    const trace = storageFor(mode).getDecisionTraceByEvent(event.event_id);
    return trace?.target_instance === targetOf(mode) ? trace : undefined;
  }

  function presentation(mode: Mode, eventId: string, trace?: VerifiableTurnTrace, activeProcess?: ChannelRunProcess) {
    const storage = storageFor(mode);
    const event = storage.getEventById(eventId);
    if (!event || event.redacted_at_ts_ms != null) return { process: undefined, sources: [] };
    const meta = JSON.parse(event.payload_json);
    if (meta.channel_process_redacted) return { process: undefined, sources: [] };
    const process = activeProcess ?? storage.getChannelRunProcess(eventId);
    const sources = runtime.knowledgeSources(mode, eventId);
    if (!trace) return { process, sources, ...(process?.error ? { error: process.error } : {}) };
    const ids: string[] =
      meta.used_memory_ids ?? trace.steps.step3_memory_recall.recalled_memories.map((item) => item.memory_id);
    const memories = ids.length
      ? storage
          .queryMemoriesWithAudienceGuard({
            memory_ids: ids,
            principal_trust: event.principal_trust,
            audience_scope: event.audience_scope,
            current_virtual_ts: (mode === "live" ? runtime.virtualClock : runtime.sandboxClock).nowMs(),
            limit: ids.length
          })
          .map((memory) => ({ id: memory.memory_id, text: memory.content_text }))
      : [];
    const stages: Stage[] = ["gate"];
    if (trace.steps.step2_gate_safety.policy_gate_status === "PASS") stages.push("recall", "generating");
    stages.push("committed");
    return { process: { ...(process ?? { stages: stages.map((stage) => ({ stage })) }), memories }, sources };
  }

  function getStatus(channelId: string, mode: Mode, id: string): RunStatus | undefined {
    const run = active.get(runKeyOf(channelId, mode, id));
    if (run) {
      return run.trace && !findStoredEvent(channelId, mode, id)
        ? undefined
        : { ...run.state, ...presentation(mode, run.state.eventId, run.trace, run.state.process) };
    }
    const event = findStoredEvent(channelId, mode, id);
    if (!event) return queuedSessions.get(runKeyOf(channelId, mode, id))?.state;
    const base = { requestId: id, eventId: event.event_id, channelId, targetInstance: targetOf(mode) };
    const trace = getTrace(channelId, mode, id);
    if (!trace) {
      const payload = JSON.parse(event.payload_json) as {
        channel_run_status?: unknown;
        channel_suspension?: { suspensionKind?: "tool_approval" | "user_question" };
      };
      const statusFlag = payload.channel_run_status;
      return {
        ...base,
        ...presentation(mode, event.event_id),
        ...(statusFlag === "suspended_for_approval" && payload.channel_suspension?.suspensionKind
          ? { suspensionKind: payload.channel_suspension.suspensionKind } : {}),
        status:
          statusFlag === "cancelled" ||
          statusFlag === "held_pending_compliant_channel" ||
          statusFlag === "suspended_for_approval"
            ? statusFlag
            : "failed"
      };
    }
    const receipt = receiptOf(trace);
    return {
      ...base,
      traceId: trace.trace_id,
      status: receipt?.status ?? "delivering",
      text: displayedText(trace),
      ...presentation(mode, event.event_id, trace),
      deliveryFinished: true,
      receipt
    };
  }

  function writeReceipt(
    _channelId: string,
    trace: VerifiableTurnTrace,
    mode: Mode,
    status: Receipt["status"],
    spokenCharOffset: number
  ): Receipt {
    const existing = receiptOf(trace);
    if (existing) return existing;
    runtime.commitDelivery(mode, trace.turn_event_id, status, spokenCharOffset);
    return { status, spokenCharOffset };
  }

  app.get(`${basePath}/history`, (c) => {
    const auth = authenticate(c, runtime);
    if (!auth.authorized) return c.json({ error: "UNAUTHORIZED" }, 401);
    const mode = parseMode(c.req.query("mode"), "live");
    if (auth.target && auth.target !== mode) return c.json({ error: "TARGET_MISMATCH" }, 403);
    if (!mode) return c.json({ error: "INVALID_MODE" }, 400);
    const channelId = resolveChannelId(auth, c.req.query("channelId") ?? c.req.header("x-ai0-channel-id"));
    const storage = storageFor(mode);
    const events = storage.listChannelRunEvents(
      channelId,
      auth.audience ?? "only_owner",
      auth.isOwner ? undefined : auth.principalId ?? "unknown",
      c.req.query("thread")
    );
    const turns = events
      .reverse()
      .flatMap((event) => {
        const requestId = extractRequestIdFromEventId(event.event_id);
        if (requestId && active.has(runKeyOf(channelId, mode, requestId))) return [];
        const trace = storage.getDecisionTraceByEvent(event.event_id);
        if (trace && trace.target_instance !== targetOf(mode)) return [];
        const receipt = trace && receiptOf(trace);
        const status = trace ? receipt?.status : JSON.parse(event.payload_json).channel_run_status;
        return [
          {
            requestId,
            eventId: event.event_id,
            channelId,
            traceId: trace?.trace_id,
            targetInstance: targetOf(mode),
            userText: trace?.steps.step1_perception.summary_text ?? event.summary_text,
            ...presentation(mode, event.event_id, trace),
            assistantText: trace && receipt ? displayedText(trace) : "",
            generatedText: trace?.steps.step7_emitted_intent.fallback_text,
            deliveryStatus: status ?? "unknown",
            status,
            timestamp: new Date(event.virtual_ts_ms).toISOString(),
            receipt
          }
        ];
      });
    const greeting = events.length === 0 && canReadChannelGreeting(auth, channelId) && runtime.hasActiveInstance &&
      !storage.getChannelGreeting(channelId, auth.audience ?? "only_owner", "owner:local", c.req.query("thread"))
      ? readChannelGreetings(runtime.instanceDir)
      : undefined;
    return c.json({ channelId, turns, ...(greeting ? { greeting } : {}) });
  });

  app.on("GET", runPaths("/:id"), (c) => {
    const auth = authenticate(c, runtime);
    if (!auth.authorized) return c.json({ error: "UNAUTHORIZED" }, 401);
    const mode = parseMode(c.req.query("mode"), "live");
    const id = requestIdOf(c.req.param("id"));
    if (auth.target && auth.target !== mode) return c.json({ error: "TARGET_MISMATCH" }, 403);
    if (!mode || !id) return c.json({ error: "INVALID_CHANNEL_RUN" }, 400);
    const channelId = resolveChannelId(auth, c.req.query("channelId") ?? c.req.header("x-ai0-channel-id"));
    if (!accessible(auth, channelId, mode, id)) return c.json({ error: "CHANNEL_RUN_NOT_FOUND" }, 404);
    const state = getStatus(channelId, mode, id);
    return state ? c.json(state) : c.json({ error: "CHANNEL_RUN_NOT_FOUND" }, 404);
  });

  app.on("GET", runPaths("/:id/trace"), (c) => {
    const auth = authenticate(c, runtime);
    if (!auth.authorized || !auth.isOwner) return c.json({ error: "UNAUTHORIZED" }, 401);
    const mode = parseMode(c.req.query("mode"), "live");
    const id = requestIdOf(c.req.param("id"));
    if (auth.target && auth.target !== mode) return c.json({ error: "TARGET_MISMATCH" }, 403);
    if (!mode || !id) return c.json({ error: "INVALID_CHANNEL_RUN" }, 400);
    const channelId = resolveChannelId(auth, c.req.query("channelId") ?? c.req.header("x-ai0-channel-id"));
    if (active.has(runKeyOf(channelId, mode, id))) return c.json({ error: "CHANNEL_TRACE_IN_PROGRESS" }, 409);
    const trace = getTrace(channelId, mode, id);
    return trace ? c.json({ trace }) : c.json({ error: "CHANNEL_TRACE_NOT_FOUND" }, 404);
  });

  app.on("POST", runPaths(""), async (c) => {
    const auth = authenticate(c, runtime);
    if (!auth.authorized) return c.json({ error: "UNAUTHORIZED" }, 401);
    const body = await readBody(c);
    const id = requestIdOf(body.requestId);
    const mode = parseMode(body.mode);
    const input = typeof body.text === "string" ? body.text.trim() : "";
    if (!id || !mode || !input || input.length > MAX_TEXT_LENGTH) {
      return c.json({ error: "INVALID_CHANNEL_RUN" }, 400);
    }
    const channelId = resolveChannelId(auth, body.channelId ?? c.req.header("x-ai0-channel-id"));
    if (auth.target && auth.target !== mode) return c.json({ error: "TARGET_MISMATCH" }, 403);
    if (mode === "live" && !runtime.hasActiveInstance) {
      return c.json({ error: "INSTANCE_NOT_AWAKENED", readiness: runtime.computeReadiness() }, 503);
    }
    const lifetime = runtime.targetSignal(mode);
    if (lifetime.aborted) return c.json({ error: "TARGET_UNAVAILABLE" }, 503);
    const eventId = EVENT_PREFIX + id;
    const targetInstance = targetOf(mode);
    const runKey = runKeyOf(channelId, mode, id);
    const thread = typeof body.thread === "string" ? body.thread : undefined;
    if (active.has(runKey)) return c.json({ error: "CHANNEL_RUN_IN_PROGRESS" }, 409);

    const storage = storageFor(mode);
    const existingEvent = storage.getEventById(eventId);
    if (existingEvent && !accessible(auth, channelId, mode, id)) return c.json({ error: "CHANNEL_RUN_ID_CONFLICT" }, 409);
    if (existingEvent && findStoredEvent(channelId, mode, id)?.summary_text !== input) {
      return c.json({ error: "CHANNEL_RUN_ID_CONFLICT" }, 409);
    }
    const archived = existingEvent ? getStatus(channelId, mode, id) : undefined;
    if (archived && !archived.deliveryFinished) {
      return c.json({ error: "CHANNEL_RUN_ALREADY_ENDED", run: archived }, 409);
    }
    const audience = auth.audience ?? "only_owner";
    const sessionEvents = archived ? [] : storage.listChannelRunEvents(channelId, audience, auth.principalId, thread);
    if (sessionEvents.some(event => JSON.parse(event.payload_json).channel_run_status === "suspended_for_approval" &&
        !storage.getDecisionTraceByEvent(event.event_id))) {
      return c.json({ error: "CHANNEL_TARGET_BUSY" }, 409);
    }
    if (
      !archived &&
      Array.from(active.values()).some(
        (entry) =>
          entry.storage === storage &&
          entry.state.channelId === channelId &&
          entry.state.targetInstance === targetInstance &&
          entry.principalId === auth.principalId &&
          (entry.audience ?? "only_owner") === audience &&
          entry.thread === thread
      )
    ) {
      return c.json({ error: "CHANNEL_TARGET_BUSY" }, 409);
    }
    const selected = body.greeting;
    const canSelectGreeting = runtime.hasActiveInstance && canReadChannelGreeting(auth, channelId);
    let greetingIndex: number | undefined;
    let greetingRevision: string | undefined;
    if (!archived && canSelectGreeting) {
      const selection = storage.getChannelGreeting(channelId, audience, "owner:local", thread);
      greetingIndex = selection?.index;
      greetingRevision = selection?.revision;
    }
    if (!archived && selected !== undefined) {
      if (!canSelectGreeting) return c.json({ error: "CHANNEL_GREETING_FORBIDDEN" }, 403);
      if (!selected || typeof selected !== "object" || !("index" in selected) || !validOffset(selected.index) ||
          !("revision" in selected) || typeof selected.revision !== "string") {
        return c.json({ error: "INVALID_CHANNEL_GREETING" }, 400);
      }
      if (sessionEvents.length || greetingRevision !== undefined) {
        if (selected.index !== greetingIndex || selected.revision !== greetingRevision) {
          return c.json({ error: "CHANNEL_GREETING_ALREADY_SELECTED" }, 409);
        }
      } else {
        const greetings = readChannelGreetings(runtime.instanceDir);
        if (!greetings || greetings.revision !== selected.revision ||
            !greetings.options.some(option => option.index === selected.index)) {
          return c.json({ error: "CHANNEL_GREETING_CHANGED" }, 409);
        }
        greetingIndex = selected.index;
        greetingRevision = selected.revision;
      }
    }

    const controller = new AbortController();
    let settle!: () => void;
    const settled = new Promise<void>(resolve => { settle = resolve; });
    const run: ActiveRun = {
      storage,
      principalId: auth.principalId,
      audience: auth.audience,
      thread,
      controller,
      sentChars: 0,
      startedAt: performance.now(),
      settled,
      settle,
      state: { requestId: id, eventId: existingEvent?.event_id ?? eventId, channelId, targetInstance, status: "accepted" }
    };
    if (!archived) active.set(runKey, run);

    const disconnect = () => controller.abort();
    const isCurrent = () => !lifetime.aborted && storageFor(mode) === storage;
    const requestSignal = auth.pluginId
      ? AbortSignal.any([c.req.raw.signal, lifetime, runtime.pluginSignal(auth.pluginId, mode)])
      : AbortSignal.any([c.req.raw.signal, lifetime]);
    requestSignal.addEventListener("abort", disconnect, { once: true });
    if (requestSignal.aborted) disconnect();
    const messageId = `${run.state.eventId}:a`;
    const start = run.startedAt;
    const process: ChannelRunProcess = { stages: [] };
    if (!archived) run.state.process = process;
    const saveProcess = () => {
      process.elapsedMs ??= Math.round(performance.now() - start);
      storageFor(mode).saveChannelRunProcess(run.state.eventId, process);
    };

    return createSseResponse(async (write) => {
      const stage = (value: Stage) => {
        run.state.stage = value;
        if (value === "generating") run.state.status = "generating";
        if (value === "suspended_for_approval") run.state.status = "suspended_for_approval";
        const data = { stage: value, elapsedMs: Math.round(performance.now() - start),
          ...(value === "generating" && run.toolScope?.principalTrust === "owner_verified" && run.toolScope.audience === "only_owner"
            ? { canSteer: true } : {}) };
        process.stages.push(data);
        write({ type: "data-turn-stage", data });
      };
      const emitState = () => {
        const { text: _text, ...metadata } = run.state;
        const visible = accessible(auth, channelId, mode, id)
          ? presentation(
              mode,
              run.state.eventId,
              run.trace ?? (archived ? getTrace(channelId, mode, id) : undefined),
              run.state.process
            )
          : { process: undefined, sources: [] };
        write({ type: "data-turn", data: { ...metadata, ...visible } });
      };

      try {
        write({ type: "start", messageId });
        if (archived) {
          run.state = { ...archived };
        } else {
          stage("accepted");
          emitState();
          const turn = await runtime.handleChannelTurn(
            {
              channel_id: channelId,
              principalId: auth.principalId,
              audience_scope: auth.audience,
              venue_type: auth.audience?.startsWith("group:")
                ? "group_chat"
                : auth.audience === "public_all"
                  ? "public_livestream"
                  : "private_1on1",
              thread,
              text: input,
              mode
            },
            {
              eventId: run.state.eventId,
              signal: controller.signal,
              onStage: stage,
              onToolScope: scope => { run.toolScope = scope; },
              onReasoning: (delta) => {
                controller.signal.throwIfAborted();
                if (!findStoredEvent(channelId, mode, id) || !accessible(auth, channelId, mode, id)) return;
                process.reasoning = delta === null ? undefined : (process.reasoning ?? "") + delta;
                write({ type: "data-turn-reasoning", data: { delta } });
              },
              deferDeliveryReceipt: true,
              greetingIndex,
              greetingRevision,
              enableUserQuestions: auth.principalId === "owner:local" && (auth.isOwner || auth.audience === "only_owner"),
              enableOwnerWorkspaceTools: mode === "live" && auth.principalId === "owner:local" &&
                (channelId === "builtin.webchat" || channelId.startsWith("builtin.webchat.")) &&
                (auth.isOwner || (auth.pluginId === "builtin.webchat" && auth.audience === "only_owner" &&
                  auth.target === "live" && auth.scopedChannelId === channelId))
            }
          );
          if (!isCurrent()) throw new Error("INSTANCE_CHANGED");
          run.trace = turn.trace;
          run.state.traceId = turn.trace.trace_id;
          run.state.provider = turn.provider;
          process.provider = turn.provider ?? { name: "local", model: "policy-guard" };
          process.usage = turn.usage;
          process.turnUsage = turn.turnUsage;
          process.usageCoverage = turn.usageCoverage;
          process.budgetExceeded = turn.budgetExceeded;
          process.deliverables = turn.deliverables;
          stage("committed");
          run.state.status = "delivering";
          stage("delivering");
          storageFor(mode).saveChannelRunProcess(run.state.eventId, process);
          emitState();
          run.state.text = "";
          write({ type: "text-start", id: messageId });
          const characters = Array.from(turn.expression.fallback_text);
          for (let offset = 0; offset < characters.length; offset += 18) {
            if (!isCurrent()) throw new Error("INSTANCE_CHANGED");
            controller.signal.throwIfAborted();
            if (!findStoredEvent(channelId, mode, id)) throw new Error("CHANNEL_RUN_REDACTED");
            const chunk = characters.slice(offset, offset + 18);
            const delta = chunk.join("");
            run.sentChars += chunk.length;
            run.state.text += delta;
            write({ type: "text-delta", id: messageId, delta });
            if (run.sentChars < characters.length) await wait(12, undefined, { signal: controller.signal });
          }
          write({ type: "text-end", id: messageId });
          run.state.deliveryFinished = true;
          saveProcess();
        }

        if (archived?.text) {
          write({ type: "text-start", id: messageId });
          write({ type: "text-delta", id: messageId, delta: archived.text });
          write({ type: "text-end", id: messageId });
        }
        emitState();
        write({ type: "finish", finishReason: "stop" });
      } catch (error) {
        if (!isCurrent()) {
          write({ type: "error", errorText: "INSTANCE_CHANGED" });
          write({ type: "finish", finishReason: "error" });
          return;
        }
        if (error instanceof ChannelTurnSuspended) {
          stage("suspended_for_approval");
          run.state.suspensionKind = error.checkpoint.suspensionKind ?? "tool_approval";
          saveProcess();
          emitState();
          write({ type: "finish", finishReason: "other" });
          return;
        }
        if (
          !controller.signal.aborted &&
          (error instanceof ModelContextLimitError ||
            error instanceof ProviderNotConfiguredError ||
            error instanceof InstanceNotAwakenedError ||
            error instanceof UpstreamInferenceError)
        ) {
          process.error = error.code;
        }
        if (!archived) saveProcess();
        if (!controller.signal.aborted && error instanceof PendingExpressionDelivery) {
          run.state.status = error.code;
          storageFor(mode).holdChannelRunIntent(channelId, run.state.eventId, error.intent);
        } else if (!run.trace) {
          const status = controller.signal.aborted ? "cancelled" : "failed";
          run.state.status = status;
          storageFor(mode).markChannelRunEnded(channelId, run.state.eventId, status);
        } else if (!findStoredEvent(channelId, mode, id)) {
          run.state.status = "failed";
        }
        emitState();
        if (run.state.status === "failed") write({ type: "error", errorText: process.error ?? "CHANNEL_TURN_FAILED" });
        write({ type: "finish", finishReason: run.state.status === "failed" ? "error" : "other" });
      } finally {
        if (!archived) active.delete(runKey);
        run.settle();
        requestSignal.removeEventListener("abort", disconnect);
      }
    }, disconnect);
  });

  app.on("POST", runPaths("/:id/steer"), async c => {
    const auth = authenticate(c, runtime);
    if (!auth.authorized) return c.json({ error: "UNAUTHORIZED" }, 401);
    if (auth.principalId !== "owner:local" || (!auth.isOwner && auth.audience !== "only_owner")) return c.json({ error: "OWNER_REQUIRED" }, 403);
    const body = await readBody(c);
    const id = requestIdOf(c.req.param("id"));
    const mode = parseMode(body.mode);
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!mode || !id || !text || text.length > 8000) return c.json({ error: "INVALID_CHANNEL_STEER" }, 400);
    if (auth.target && auth.target !== mode) return c.json({ error: "TARGET_MISMATCH" }, 403);
    const channelId = resolveChannelId(auth, body.channelId ?? c.req.header("x-ai0-channel-id"));
    if (!accessible(auth, channelId, mode, id)) return c.json({ error: "CHANNEL_RUN_NOT_FOUND" }, 404);
    const run = active.get(runKeyOf(channelId, mode, id));
    if (!run || run.storage !== storageFor(mode) || run.controller.signal.aborted || run.state.status !== "generating" ||
      run.toolScope?.principalId !== auth.principalId || run.toolScope.principalTrust !== "owner_verified" ||
      run.toolScope.audience !== "only_owner") return c.json({ error: "CHANNEL_RUN_NOT_STEERABLE" }, 409);
    try {
      const inputId = runtime.selectTarget(mode).agent.steerActiveRun(run.state.eventId, run.toolScope, text);
      return inputId ? c.json({ inputId, status: "queued" }, 202) : c.json({ error: "CHANNEL_RUN_NOT_STEERABLE" }, 409);
    } catch (error) {
      if (error instanceof RangeError) return c.json({ error: "CHANNEL_STEER_QUEUE_FULL" }, 429);
      throw error;
    }
  });

  app.on("POST", runPaths("/:id/inputs"), async c => {
    const auth = authenticate(c, runtime);
    if (!auth.authorized) return c.json({ error: "UNAUTHORIZED" }, 401);
    if (auth.principalId !== "owner:local" || (!auth.isOwner && auth.audience !== "only_owner")) return c.json({ error: "OWNER_REQUIRED" }, 403);
    const body = await readBody(c);
    const id = requestIdOf(c.req.param("id"));
    const mode = parseMode(body.mode);
    const action = body.action;
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!id || !mode || !text || text.length > 8000 || body.sessionId !== undefined || body.thread !== undefined ||
      (action !== "steer" && action !== "followup" && action !== "inject")) return c.json({ error: "INVALID_CHANNEL_SESSION_INPUT" }, 400);
    if (auth.target && auth.target !== mode) return c.json({ error: "TARGET_MISMATCH" }, 403);
    const channelId = resolveChannelId(auth, body.channelId ?? c.req.header("x-ai0-channel-id"));
    const resolved = ownerOrigin(auth, channelId, mode, id);
    if (!resolved) return c.json({ error: "CHANNEL_SESSION_NOT_FOUND" }, 404);
    const { scope, storage, agent, thread } = resolved;
    const currentRuns = () => [...active.values()].filter(run => run.storage === storage && run.state.channelId === channelId &&
      run.thread === thread && run.principalId === scope.principalId && (run.audience === undefined || run.audience === scope.audience) &&
      (!run.toolScope || sameAgentToolScope(run.toolScope, scope)));
    try {
      if (action === "inject") return c.json({ action, status: "queued", inputId: agent.injectSessionContext(scope, text) }, 202);
      if (action === "steer") {
        const [current] = currentRuns();
        if (current?.toolScope && current.state.status === "generating") {
          const inputId = agent.steerActiveRun(current.state.eventId, scope, text);
          if (inputId) return c.json({ action, status: "queued", inputId, requestId: current.state.requestId }, 202);
        }
      }
      if (storage.listChannelRunEvents(channelId, scope.audience, scope.principalId, thread).some(event => {
        const meta = JSON.parse(event.payload_json);
        return meta.thread === thread && meta.channel_run_status === "suspended_for_approval";
      })) return c.json({ error: "CHANNEL_SESSION_WAITING_FOR_HUMAN" }, 409);
      if (queuedSessions.size >= 64) return c.json({ error: "CHANNEL_SESSION_QUEUE_FULL" }, 429);
      const requestId = randomUUID();
      const queuedKey = runKeyOf(channelId, mode, requestId);
      const queued: QueuedSessionRun = { scope, controller: new AbortController(),
        state: { requestId, eventId: EVENT_PREFIX + requestId, channelId, targetInstance: targetOf(mode), status: "accepted" } };
      queuedSessions.set(queuedKey, queued);
      const lifetime = runtime.targetSignal(mode);
      const signal = AbortSignal.any([lifetime, queued.controller.signal]);
      const endpoint = new URL(c.req.url);
      endpoint.pathname = `${basePath}/runs`;
      endpoint.search = "";
      void agent.scheduleSessionFollowup(scope, async () => {
        for (let busy = currentRuns(); busy.length; busy = currentRuns()) await Promise.all(busy.map(run => run.settled));
        signal.throwIfAborted();
        if (storageFor(mode) !== storage || !findStoredEvent(channelId, mode, id)) throw new Error("The source channel session changed");
        const response = await app.fetch(new Request(endpoint, {
          method: "POST", headers: { "x-ai0-owner-token": runtime.ownerMasterToken, "content-type": "application/json" },
          body: JSON.stringify({ requestId, mode, channelId, thread, text }), signal
        }));
        if (!response.ok) throw new Error("The channel did not accept the new turn");
        await response.body?.pipeTo(new WritableStream<Uint8Array>());
        queuedSessions.delete(queuedKey);
      }).catch(() => {
        if (queued.state.status !== "cancelled") queued.state.status = "failed";
        const expiry = setTimeout(() => queuedSessions.delete(queuedKey), 60_000);
        expiry.unref();
      });
      return c.json({ action, status: "queued", requestId }, 202);
    } catch (error) {
      if (error instanceof RangeError) return c.json({ error: "CHANNEL_SESSION_QUEUE_FULL" }, 429);
      throw error;
    }
  });

  app.on(["GET", "POST"], runPaths("/:id/schedules"), async c => {
    const auth = authenticate(c, runtime);
    if (!auth.authorized) return c.json({ error: "UNAUTHORIZED" }, 401);
    if (auth.principalId !== "owner:local" || (!auth.isOwner && auth.audience !== "only_owner")) return c.json({ error: "OWNER_REQUIRED" }, 403);
    const id = requestIdOf(c.req.param("id"));
    const mode = parseMode(c.req.query("mode"));
    if (!id || !mode) return c.json({ error: "INVALID_SCHEDULE_REQUEST" }, 400);
    if (auth.target && auth.target !== mode) return c.json({ error: "TARGET_MISMATCH" }, 403);
    const channelId = resolveChannelId(auth, c.req.query("channelId") ?? c.req.header("x-ai0-channel-id"));
    const resolved = ownerOrigin(auth, channelId, mode, id);
    const scheduler = runtime.getHostScheduler(mode);
    if (!resolved || !scheduler) return c.json({ error: "CHANNEL_SCHEDULE_UNAVAILABLE" }, 404);
    if (c.req.method === "GET") return c.json({ schedules: scheduler.list(resolved.scope) });
    const parsed = AgentScheduleInputSchema.safeParse(await readBody(c));
    if (!parsed.success) return c.json({ error: "INVALID_SCHEDULE_REQUEST" }, 400);
    try {
      return c.json({ schedule: scheduler.create({ scope: resolved.scope, sourceEventId: resolved.origin.event_id,
        channelId, taint: "trusted_owner" }, parsed.data) }, 201);
    } catch (error) {
      if (error instanceof TypeError || error instanceof RangeError) return c.json({ error: "INVALID_SCHEDULE_RULE", message: error.message }, 400);
      throw error;
    }
  });

  app.on("POST", runPaths("/:id/stop"), async (c) => {
    const auth = authenticate(c, runtime);
    if (!auth.authorized) return c.json({ error: "UNAUTHORIZED" }, 401);
    const body = await readBody(c);
    const id = requestIdOf(c.req.param("id"));
    const mode = parseMode(body.mode);
    const offset = body.spokenCharOffset ?? 0;
    if (auth.target && auth.target !== mode) return c.json({ error: "TARGET_MISMATCH" }, 403);
    if (!mode || !id || !validOffset(offset)) return c.json({ error: "INVALID_CHANNEL_RUN" }, 400);
    const channelId = resolveChannelId(auth, body.channelId ?? c.req.header("x-ai0-channel-id"));
    if (!accessible(auth, channelId, mode, id)) return c.json({ error: "CHANNEL_RUN_NOT_FOUND" }, 404);
    const run = active.get(runKeyOf(channelId, mode, id));
    if (!run && !findStoredEvent(channelId, mode, id)) {
      const queued = queuedSessions.get(runKeyOf(channelId, mode, id));
      if (queued?.state.status === "accepted") {
        queued.state.status = "cancelled";
        queued.controller.abort();
        return c.json(queued.state);
      }
    }
    const trace = getTrace(channelId, mode, id);
    if (trace && !receiptOf(trace)) {
      const available = run?.sentChars ?? Array.from(trace.steps.step7_emitted_intent.fallback_text).length;
      const receipt = writeReceipt(channelId, trace, mode, "interrupted", Math.min(offset, available));
      if (run) {
        run.state.status = receipt.status;
        run.state.receipt = receipt;
        run.state.text = Array.from(trace.steps.step7_emitted_intent.fallback_text)
          .slice(0, receipt.spokenCharOffset)
          .join("");
        run.state.deliveryFinished = true;
      }
    } else if (!run && getStatus(channelId, mode, id)?.status === "suspended_for_approval") {
      const storage = storageFor(mode);
      const event = findStoredEvent(channelId, mode, id)!;
      const checkpointId = JSON.parse(event.payload_json).channel_suspension?.checkpointId;
      const stopped = storage.runInTransaction(() => {
        if (typeof checkpointId !== "string" || !storage.cancelSuspendedTurnCheckpoint(checkpointId)) return false;
        storage.markChannelRunEnded(channelId, event.event_id, "cancelled");
        return true;
      });
      if (!stopped) return c.json({ error: "CHANNEL_RUN_RESUME_IN_PROGRESS" }, 409);
    } else if (!run && getStatus(channelId, mode, id)?.status === "held_pending_compliant_channel") {
      storageFor(mode).markChannelRunEnded(channelId, EVENT_PREFIX + id, "cancelled");
    } else if (run && !trace) {
      run.state.status = "cancelled";
      storageFor(mode).markChannelRunEnded(channelId, run.state.eventId, "cancelled");
    }
    if (run?.state.process) run.state.process.elapsedMs ??= Math.round(performance.now() - run.startedAt);
    run?.controller.abort();
    const current = getStatus(channelId, mode, id);
    return current ? c.json(current) : c.json({ error: "CHANNEL_RUN_NOT_FOUND" }, 404);
  });

  app.on("POST", runPaths("/:id/receipt"), async (c) => {
    const auth = authenticate(c, runtime);
    if (!auth.authorized) return c.json({ error: "UNAUTHORIZED" }, 401);
    const body = await readBody(c);
    const id = requestIdOf(c.req.param("id"));
    const mode = parseMode(body.mode);
    const offset = body.spokenCharOffset;
    if (auth.target && auth.target !== mode) return c.json({ error: "TARGET_MISMATCH" }, 403);
    if (!mode || !id || !validOffset(offset)) return c.json({ error: "INVALID_CHANNEL_RECEIPT" }, 400);
    const channelId = resolveChannelId(auth, body.channelId ?? c.req.header("x-ai0-channel-id"));
    if (!accessible(auth, channelId, mode, id)) return c.json({ error: "CHANNEL_RUN_NOT_FOUND" }, 404);
    const trace = getTrace(channelId, mode, id);
    if (!trace) return c.json({ error: "CHANNEL_TRACE_NOT_FOUND" }, 404);
    const run = active.get(runKeyOf(channelId, mode, id));
    if (run && !run.state.deliveryFinished) return c.json({ error: "CHANNEL_DELIVERY_IN_PROGRESS" }, 409);
    const existing = receiptOf(trace);
    const length = Array.from(trace.steps.step7_emitted_intent.fallback_text).length;
    const receiptStatus = body.boundary === "silenced" ? ("interrupted" as const) : ("completed" as const);
    if (!existing && receiptStatus === "completed" && offset !== length) {
      return c.json({ error: "INVALID_CHANNEL_RECEIPT_OFFSET" }, 400);
    }
    const receipt = writeReceipt(channelId, trace, mode, receiptStatus, Math.min(offset, length));
    if (run) {
      run.state.status = receipt.status;
      run.state.receipt = receipt;
    }
    return c.json(getStatus(channelId, mode, id));
  });

  app.post(`${basePath}/clear`, async (c) => {
    const auth = authenticate(c, runtime);
    if (!auth.authorized) return c.json({ error: "UNAUTHORIZED" }, 401);
    const body = await readBody(c);
    const mode = parseMode(body.mode, "live") ?? "live";
    const channelId = resolveChannelId(auth, body.channelId ?? c.req.header("x-ai0-channel-id"));
    return c.json(runtime.clearChannelTranscript(channelId, mode));
  });
}
