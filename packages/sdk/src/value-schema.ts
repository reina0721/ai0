import type { AgentValueSchema } from "@ai0/protocol";

export function zodValueSchema<T>(
  schema: { parse(value: unknown): T },
  jsonSchema: AgentValueSchema["jsonSchema"]
): AgentValueSchema {
  return { jsonSchema, parse: input => schema.parse(input) };
}
