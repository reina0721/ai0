import type { AgentToolDefinition, AgentToolScope } from "@kernelbrand/protocol";
import type { ScopedBackgroundJobs } from "./background-jobs.js";

export interface SessionSearchPort {
  search(scope: AgentToolScope, query: string, limit: number, after?: string): unknown;
  snapshot(scope: AgentToolScope, checkpointId: string): unknown;
}

function controlTool(
  name: string, description: string, properties: Record<string, Record<string, unknown>>, required: string[],
  invoke: (scope: AgentToolScope, input: Record<string, unknown>, signal: AbortSignal) => unknown,
  mutation = false, external = false
): AgentToolDefinition {
  return {
    name, description, capabilityRisk: mutation ? "low_read_and_scoped_write" : "read_only_safe",
    ...(external ? { resultTaint: "untrusted_external" as const } : {}),
    inputSchema: {
      jsonSchema: { type: "object", properties, required, additionalProperties: false },
      parse(raw) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Expected an object");
        const input = raw as Record<string, unknown>;
        if (Object.keys(input).some(key => !Object.hasOwn(properties, key))) throw new Error("Unexpected parameter");
        for (const key of required) if (input[key] === undefined) throw new Error("Missing " + key);
        for (const [key, value] of Object.entries(input)) {
          const prop = properties[key]!;
          if (prop.type === "string" && (typeof value !== "string" || !value.trim() || value.length > Number(prop.maxLength))) throw new Error("Invalid " + key);
          if (prop.type === "integer" && (typeof value !== "number" || !Number.isSafeInteger(value) || value < Number(prop.minimum) || value > Number(prop.maximum))) throw new Error("Invalid " + key);
        }
        return input;
      }
    },
    resultSchema: { jsonSchema: { type: "object" }, parse: value => value },
    async execute(call, signal, context) {
      signal.throwIfAborted();
      if (!context?.scope) return { status: "failed", error: "Tool scope required" };
      try {
        const value = await invoke(context.scope, call.input as Record<string, unknown>, signal);
        const status = (name === "agent.read_job" || name === "agent.wait_job") && value && typeof value === "object" && "status" in value ? value.status : undefined;
        return { status: "verified", value, ...(typeof status === "string" && status !== "running" ? {operationSucceeded: status === "completed"} : {}) };
      }
      catch (error) { signal.throwIfAborted(); return { status: "failed", error: error instanceof Error ? error.message : String(error) }; }
    },
    project: value => value
  };
}

export function createScopedControlTools(jobs: ScopedBackgroundJobs, sessions?: SessionSearchPort): AgentToolDefinition[] {
  const id = { type: "string", maxLength: 256 };
  const tools = [
    controlTool("agent.list_jobs", "List background jobs in this session.", {}, [], scope => ({ jobs: jobs.list(scope) })),
    controlTool("agent.read_job", "Consume retained output since the previous model read.", { jobId: id }, ["jobId"],
      (scope, input) => jobs.read(scope, String(input.jobId)), false, true),
    controlTool("agent.wait_job", "Wait for a background job to settle.", { jobId: id, timeoutMs: { type: "integer", minimum: 0, maximum: 300000 } }, ["jobId"],
      (scope, input, signal) => jobs.wait(scope, String(input.jobId), Number(input.timeoutMs ?? 15000), signal), false, true),
    controlTool("agent.cancel_job", "Cancel an owned background job.", { jobId: id }, ["jobId"],
      (scope, input) => jobs.cancel(scope, String(input.jobId)), true)
  ];
  if (sessions) tools.push(
    controlTool("agent.search_sessions", "Search authorized dialogue checkpoints.", {
      query: { type: "string", maxLength: 256 }, limit: { type: "integer", minimum: 1, maximum: 50 }, after: id
    }, ["query"], (scope, input) => sessions.search(scope, String(input.query), Number(input.limit ?? 10), input.after as string | undefined), false, true),
    controlTool("agent.read_session_snapshot", "Read the visible text of one authorized checkpoint.", { checkpointId: id }, ["checkpointId"],
      (scope, input) => sessions.snapshot(scope, String(input.checkpointId)), false, true)
  );
  return tools;
}
