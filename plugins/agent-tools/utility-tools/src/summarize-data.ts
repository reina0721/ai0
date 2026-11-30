import { z } from "zod";
import { zodValueSchema } from "@kernelbrand/sdk";
import type { AgentToolDefinition } from "@kernelbrand/protocol";

const input = z.discriminatedUnion("format", [
  z
    .object({
      format: z.literal("table"),
      rows: z.array(z.record(z.union([z.string(), z.number().finite(), z.boolean(), z.null()]))).max(2000)
    })
    .strict(),
  z.object({ format: z.literal("log"), text: z.string().max(262144) }).strict()
]);

export const summarizeData: AgentToolDefinition = {
  name: "util.summarize_data",
  description: "Compute row and column statistics for a JSON table, or severity counts for log lines.",
  capabilityRisk: "read_only_safe",
  concurrencySafe: true,
  inputSchema: zodValueSchema(input, {
    type: "object",
    required: ["format"],
    properties: {
      format: { type: "string", enum: ["table", "log"] },
      rows: { type: "array", maxItems: 2000, items: { type: "object" } },
      text: { type: "string", maxLength: 262144 }
    },
    additionalProperties: false
  }),
  resultSchema: zodValueSchema(z.object({}).passthrough(), { type: "object" }),
  execute(call, signal) {
    signal.throwIfAborted();
    const parsed = input.safeParse(call.input);
    if (!parsed.success) return { status: "failed", error: parsed.error.message };
    const data = parsed.data;
    if (data.format === "log") {
      const counts = new Map<string, number>();
      const lines = data.text.split(/\r?\n/u);
      if (!lines.at(-1)) lines.pop();
      for (const line of lines) {
        const level =
          /\b(TRACE|DEBUG|INFO|WARN(?:ING)?|ERROR|FATAL)\b/iu.exec(line)?.[1]?.toUpperCase() ?? "UNKNOWN";
        const key = level === "WARNING" ? "WARN" : level;
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      return { status: "verified", value: { lineCount: lines.length, levels: Object.fromEntries(counts) } };
    }
    const columns = new Map<string, { present: number; numeric: number; min?: number; max?: number }>();
    for (const row of data.rows)
      for (const [key, value] of Object.entries(row)) {
        if (columns.size >= 256 && !columns.has(key))
          return { status: "failed", error: "Table exceeds 256 columns" };
        const stats = columns.get(key) ?? { present: 0, numeric: 0 };
        if (value !== null) stats.present++;
        if (typeof value === "number") {
          stats.numeric++;
          stats.min = Math.min(stats.min ?? value, value);
          stats.max = Math.max(stats.max ?? value, value);
        }
        columns.set(key, stats);
      }
    return {
      status: "verified",
      value: {
        rowCount: data.rows.length,
        columns: Array.from(columns, ([name, stats]) => ({
          name,
          ...stats,
          missing: data.rows.length - stats.present
        }))
      }
    };
  },
  project: (value) => value
};
