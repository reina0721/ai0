import { z } from "zod";
import { TaintLevelSchema } from "../control-plane/index.js";

export const AuthorityRoleSchema = z.enum([
  "system_invariant",
  "developer_frame",
  "user",
  "untrusted_observation"
]);

export const AgentContentPartSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("text"),
    text: z.string()
  }),
  z.object({
    type: z.literal("image"),
    mimeType: z.string().min(1),
    dataOrUri: z.string().min(1),
    altText: z.string().optional()
  }),
  z.object({
    type: z.literal("audio"),
    mimeType: z.string().min(1),
    dataOrUri: z.string().min(1),
    durationMs: z.number().finite().nonnegative().optional(),
    transcriptPreview: z.string().optional()
  }),
  z.object({
    type: z.literal("document"),
    mimeType: z.string().min(1),
    dataOrUri: z.string().min(1),
    title: z.string().optional(),
    extractedTextPreview: z.string().optional()
  }),
  z.object({
    type: z.literal("artifact_ref"),
    artifactId: z.string().min(1),
    byteLength: z.number().int().nonnegative(),
    previewText: z.string()
  })
]);

export type AgentContentPart = z.infer<typeof AgentContentPartSchema>;

export const AgentMessageContentSchema = z.union([
  z.string(),
  z.array(AgentContentPartSchema)
]);
export type AgentMessageContent = z.infer<typeof AgentMessageContentSchema>;

export function extractMessageText(content: AgentMessageContent): string {
  if (typeof content === "string") return content;
  return content
    .map((part) => {
      switch (part.type) {
        case "text":
          return part.text;
        case "image":
          return part.altText ? `[image:${part.mimeType} ${part.altText}]` : `[image:${part.mimeType}]`;
        case "audio":
          return part.transcriptPreview ? `[audio:${part.mimeType} ${part.transcriptPreview}]` : `[audio:${part.mimeType}]`;
        case "document":
          return part.extractedTextPreview
            ? `[document:${part.title ?? part.mimeType} ${part.extractedTextPreview}]`
            : `[document:${part.title ?? part.mimeType}]`;
        case "artifact_ref":
          return `[artifact:${part.artifactId} (${part.byteLength}B)]\n${part.previewText}`;
      }
    })
    .join("\n");
}

export function serializeMessageContentForFingerprint(content: AgentMessageContent): string {
  return typeof content === "string" ? content : JSON.stringify(content);
}

export function measureMessageContentChars(content: AgentMessageContent): number {
  if (typeof content === "string") return content.length;
  let total = 0;
  for (const part of content) {
    if (part.type === "text") total += part.text.length;
    else if (part.type === "artifact_ref") total += part.previewText.length + 48;
    else total += Math.min(512, part.dataOrUri.length) + 32;
  }
  return total;
}

export function sliceMessageContentToBudget(content: AgentMessageContent, maxChars: number): AgentMessageContent {
  if (typeof content === "string") return content.slice(0, maxChars);
  if (measureMessageContentChars(content) <= maxChars) return structuredClone(content);
  const out: AgentContentPart[] = [];
  let remaining = maxChars;
  for (const part of content) {
    if (remaining <= 0) break;
    if (part.type === "text") {
      const sliced = part.text.slice(0, remaining);
      out.push({ type: "text", text: sliced });
      remaining -= sliced.length;
    } else if (part.type === "artifact_ref") {
      const slicedPreview = part.previewText.slice(0, Math.max(0, remaining - 48));
      out.push({ ...part, previewText: slicedPreview });
      remaining -= slicedPreview.length + 48;
    } else {
      const cost = Math.min(512, part.dataOrUri.length) + 32;
      if (cost <= remaining) {
        out.push(structuredClone(part));
        remaining -= cost;
      }
    }
  }
  return out;
}

export const AgentPromptInputSchema = z.object({
  role: AuthorityRoleSchema,
  content: AgentMessageContentSchema,
  source: z.string().min(1).optional(),
  id: z.string().min(1).optional(),
  version: z.string().min(1).optional(),
  provenanceRefs: z
    .object({
      memoryIds: z.array(z.string()).optional(),
      eventIds: z.array(z.string()).optional(),
      toolCallIds: z.array(z.string()).optional()
    })
    .optional()
});

export const AgentToolCallSchema = z.object({
  kind: z.literal("tool"),
  id: z.string().min(1),
  name: z.string().min(1),
  input: z.unknown()
});

export const AgentToolResultSchema = z.union([
  z.object({
    status: z.enum(["verified", "unverified"]),
    value: z.unknown(),
    resultTaint: TaintLevelSchema.optional(),
    artifactRefId: z.string().optional(),
    provenanceRefs: z.object({ memoryIds: z.array(z.string()), eventIds: z.array(z.string()) }).optional()
  }),
  z.object({ status: z.literal("failed"), error: z.string() })
]);

export const AgentRoundSchema = z.object({
  text: z.string(),
  receipts: z.array(z.object({ call: AgentToolCallSchema, result: AgentToolResultSchema }))
});

export const AgentTurnStopReasonSchema = z.enum([
  "finished",
  "step_limit",
  "suspended_for_approval"
]);

export const AgentTurnReportSchema = z.object({
  rounds: z.array(AgentRoundSchema),
  stopReason: AgentTurnStopReasonSchema,
  goalVerification: z.enum(["verified", "unverified", "not_applicable"])
});

export type AuthorityRole = z.infer<typeof AuthorityRoleSchema>;
export type AgentPromptInput = z.infer<typeof AgentPromptInputSchema>;
export type AgentToolCall = z.infer<typeof AgentToolCallSchema>;
export type AgentToolResult = z.infer<typeof AgentToolResultSchema>;
export type AgentRound = z.infer<typeof AgentRoundSchema>;
export type AgentTurnStopReason = z.infer<typeof AgentTurnStopReasonSchema>;
export type AgentTurnReport = z.infer<typeof AgentTurnReportSchema>;

/** Studio/runtime can bind any service implementing this input and receipt shape to a configured sub-agent. */
export const TaskExecutorInputSchema = z.object({
  taskId: z.string().min(1),
  title: z.string().min(1),
  subAgentId: z.string().min(1),
  allowedTools: z.array(z.string())
});
export const TaskExecutorReceiptSchema = z.object({
  summary: z.string().min(1),
  evidence: z.record(z.unknown())
});
export type TaskExecutorInput = z.infer<typeof TaskExecutorInputSchema>;
export type TaskExecutorReceipt = z.infer<typeof TaskExecutorReceiptSchema>;

export * from "./contracts.js";
export * from "./structured-model.js";
export * from "./subagent-mailbox.js";
