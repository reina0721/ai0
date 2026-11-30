import { zodValueSchema } from "@kernelbrand/sdk";
import type { AgentToolDefinition, AgentToolScope } from "@kernelbrand/protocol";
import { z } from "zod";

export function scopedWorkspaceTool<Input>(options: {
  name: string;
  description: string;
  capabilityRisk: AgentToolDefinition["capabilityRisk"];
  requiresApproval?: boolean;
  schema: z.ZodType<Input, z.ZodTypeDef, unknown>;
  jsonSchema: Record<string, unknown>;
  execute: (input: Input, scope: AgentToolScope, signal: AbortSignal) => unknown;
}): AgentToolDefinition {
  const { name, description, capabilityRisk, requiresApproval, schema, jsonSchema, execute } = options;
  return {
    name, description, capabilityRisk, requiresApproval,
    inputSchema: zodValueSchema(schema, jsonSchema),
    resultSchema: zodValueSchema(z.object({}).passthrough(), { type: "object" }),
    async execute(call, signal, context) {
      signal.throwIfAborted();
      try {
        if (!context?.scope) throw new Error("Trusted workspace operation scope is required");
        return { status: "verified", value: await execute(schema.parse(call.input), context.scope, signal) };
      } catch (error) {
        signal.throwIfAborted();
        return { status: "failed", error: error instanceof Error ? error.message : String(error) };
      }
    },
    project: value => value
  };
}
