import {
  AgentScheduleInputSchema, AgentScheduleUpdateSchema, type AgentScheduleOrigin,
  type AgentToolDefinition, type AgentToolExecutionContext
} from "@kernelbrand/protocol";
import type { HostScheduler } from "./host-scheduler.js";

const rule = { oneOf: [
  { type: "object", additionalProperties: false, required: ["kind", "afterSeconds"], properties: {
    kind: { const: "after" }, afterSeconds: { type: "integer", minimum: 1, maximum: 31536000 } } },
  { type: "object", additionalProperties: false, required: ["kind", "at"], properties: {
    kind: { const: "at" }, at: { type: "string" }, timeZone: { type: "string" } } },
  { type: "object", additionalProperties: false, required: ["kind", "everySeconds"], properties: {
    kind: { const: "every" }, everySeconds: { type: "integer", minimum: 60, maximum: 31536000 } } },
  { type: "object", additionalProperties: false, required: ["kind", "time", "timeZone"], properties: {
    kind: { const: "daily" }, time: { type: "string", description: "HH:mm wall time" }, timeZone: { type: "string" } } },
  { type: "object", additionalProperties: false, required: ["kind", "expression", "timeZone"], properties: {
    kind: { const: "cron" }, expression: { type: "string", description: "Five cron fields" }, timeZone: { type: "string" } } }
] };
const fields = { title: { type: "string", maxLength: 120 }, prompt: { type: "string", maxLength: 4000 }, rule };
const id = { type: "string", maxLength: 96 };

function object(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("Expected schedule arguments");
  return input as Record<string, unknown>;
}

function scheduleId(value: unknown): string {
  if (typeof value !== "string" || !/^sched_[a-f0-9-]{36}$/iu.test(value)) throw new TypeError("Invalid schedule ID");
  return value;
}

function scheduleTool(
  name: string, description: string, properties: Record<string, unknown>, required: string[], mutate: boolean,
  invoke: (input: unknown, context: AgentToolExecutionContext) => unknown
): AgentToolDefinition {
  return { name, description, capabilityRisk: mutate ? "low_read_and_scoped_write" : "read_only_safe",
    inputSchema: { jsonSchema: { type: "object", properties, required, additionalProperties: false }, parse: object },
    resultSchema: { jsonSchema: { type: "object" }, parse: value => value }, project: value => value,
    execute(call, signal, context) {
      signal.throwIfAborted();
      if (!context?.scope || context.scope.principalTrust !== "owner_verified" || context.scope.audience !== "only_owner") {
        return { status: "failed", error: "Schedule access requires a verified owner scope" };
      }
      try { return { status: "verified", value: invoke(call.input, context) }; }
      catch (error) { return { status: "failed", error: error instanceof Error ? error.message : String(error) }; }
    }
  };
}

export function createScheduleTools(scheduler: HostScheduler, origin: (context: AgentToolExecutionContext) => AgentScheduleOrigin): AgentToolDefinition[] {
  return [
    scheduleTool("agent.schedule_create", "Schedule a follow-up in this conversation. Specify one rule and include a concise title and prompt.",
      fields, ["title", "prompt", "rule"], true, (input, context) => scheduler.create(origin(context), AgentScheduleInputSchema.parse(input))),
    scheduleTool("agent.schedule_list", "List schedules owned by the current conversation.", {}, [], false, (_input, context) => ({ schedules: scheduler.list(context.scope!) })),
    scheduleTool("agent.schedule_update", "Change the title, prompt or rule of an active schedule owned by this conversation.",
      { id, ...fields }, ["id"], true, (input, context) => {
        const { id: schedule, ...patch } = object(input);
        return scheduler.update(context.scope!, scheduleId(schedule), AgentScheduleUpdateSchema.parse(patch), origin(context).taint);
      }),
    scheduleTool("agent.schedule_delete", "Cancel a schedule owned by this conversation.", { id }, ["id"], true, (input, context) => ({
      deleted: scheduler.delete(context.scope!, scheduleId(object(input).id))
    }))
  ];
}
