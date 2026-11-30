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
  const sliceText = (text: string, limit: number) => {
    if (limit > 0 && limit < text.length) {
      const before = text.charCodeAt(limit - 1);
      const after = text.charCodeAt(limit);
      if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) limit--;
    }
    return text.slice(0, limit);
  };
  if (typeof content === "string") return sliceText(content, maxChars);
  if (measureMessageContentChars(content) <= maxChars) return structuredClone(content);
  const out: AgentContentPart[] = [];
  let remaining = maxChars;
  for (const part of content) {
    if (remaining <= 0) break;
    if (part.type === "text") {
      const sliced = sliceText(part.text, remaining);
      out.push({ type: "text", text: sliced });
      remaining -= sliced.length;
    } else if (part.type === "artifact_ref") {
      const slicedPreview = sliceText(part.previewText, Math.max(0, remaining - 48));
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
  /** Host-admitted material with a conversation position independent of its authority. */
  placement: z.object({
    slot: z.enum(["context_prefix", "before_history", "history_depth", "after_turn"]),
    depth: z.number().int().nonnegative().optional(),
    speaker: z.enum(["user", "assistant"]).optional(),
    /** Evict all fragments in a group together before compacting actual dialogue. */
    trimGroup: z.string().min(1).optional(),
    trimPriority: z.number().finite().optional(),
    omitWhenIncluded: z.array(z.string().min(1)).optional()
  }).optional(),
  /** Step boundary where the host admitted a message during an active turn. */
  enteredModelStep: z.number().int().nonnegative().optional(),
  taint: TaintLevelSchema.optional(),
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
    /** Outcome of the requested operation when it can be distinguished from receipt verification. */
    operationSucceeded: z.boolean().optional(),
    value: z.unknown(),
    executionNotice: z.string().optional(),
    resultTaint: TaintLevelSchema.optional(),
    artifactRefId: z.string().optional(),
    provenanceRefs: z.object({ memoryIds: z.array(z.string()), eventIds: z.array(z.string()) }).optional()
  }),
  z.object({ status: z.literal("failed"), error: z.string(), errorCode: z.string().optional(), executionNotice: z.string().optional() })
]);

export const AgentRoundSchema = z.object({
  text: z.string(),
  receipts: z.array(z.object({ call: AgentToolCallSchema, result: AgentToolResultSchema }))
});

export const AgentReplayTurnSchema = z.object({
  sourceEventId: z.string().min(1).optional(),
  coveredSourceEventIds: z.array(z.string().min(1)).optional(),
  user: AgentMessageContentSchema.optional(),
  userRole: z.enum(["user", "untrusted_observation"]).optional(),
  rounds: z.array(AgentRoundSchema),
  taint: TaintLevelSchema.optional()
});

export const AgentTokenUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative().optional(),
  reasoningTokens: z.number().int().nonnegative().optional()
});
export const AgentUsageCoverageSchema = z.object({
  requests: z.number().int().nonnegative(), metered: z.number().int().nonnegative(),
  cacheReported: z.number().int().nonnegative(), reasoningReported: z.number().int().nonnegative()
});
export type AgentTokenUsage = z.infer<typeof AgentTokenUsageSchema>;

/** Cache reads and reasoning are subsets of input and output, respectively. */
export function upstreamTokenUsage(counts?: Partial<Omit<AgentTokenUsage, "totalTokens">>): AgentTokenUsage | undefined {
  if (counts?.inputTokens === undefined || counts.outputTokens === undefined) return undefined;
  return {
    inputTokens: counts.inputTokens,
    outputTokens: counts.outputTokens,
    totalTokens: counts.inputTokens + counts.outputTokens,
    ...(counts.cachedInputTokens !== undefined && { cachedInputTokens: counts.cachedInputTokens }),
    ...(counts.reasoningTokens !== undefined && { reasoningTokens: counts.reasoningTokens })
  };
}

export const AgentTurnStopReasonSchema = z.enum([
  "finished",
  "step_limit",
  "budget_exceeded",
  "suspended_for_approval"
]);

export const PresentDeliverableInputSchema = z.object({
  path:z.string().min(1).max(1024),title:z.string().min(1).max(200).optional(),description:z.string().max(2000).optional()
}).strict();
export const PresentedFileSchema = z.object({
  path:z.string(), title:z.string().optional(), description:z.string().optional(), byteLength:z.number().int().nonnegative(), sha256:z.string()
});
export const TurnDeliverablesSummarySchema = z.object({
  files:z.array(PresentedFileSchema),
  changes:z.array(z.object({path:z.string(),kind:z.enum(["added","modified","deleted"]),
    addedLines:z.number().int().nonnegative().optional(),deletedLines:z.number().int().nonnegative().optional()})),
  partial:z.boolean()
});
export type PresentedFile = z.infer<typeof PresentedFileSchema>;
export type TurnDeliverablesSummary = z.infer<typeof TurnDeliverablesSummarySchema>;

export const AgentTurnReportSchema = z.object({
  rounds: z.array(AgentRoundSchema),
  stopReason: AgentTurnStopReasonSchema,
  usage: AgentTokenUsageSchema.optional(),
  deliverables: TurnDeliverablesSummarySchema.optional(),
  unmeteredSteps: z.number().int().nonnegative().optional(),
  usageCoverage: AgentUsageCoverageSchema.optional(),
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
export * from "./schedule.js";
