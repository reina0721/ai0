import { z } from "zod";
import type { TaintLevel } from "../control-plane/index.js";
import type { AgentToolScope } from "./contracts.js";

const timeZone = z.string().trim().min(1).max(100);
const seconds = z.number().int().min(1).max(31_536_000);

export const AgentScheduleRuleSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("after"), afterSeconds: seconds }).strict(),
  z.object({ kind: z.literal("at"), at: z.string().trim().min(1).max(36), timeZone: timeZone.optional() }).strict(),
  z.object({ kind: z.literal("every"), everySeconds: seconds.min(60) }).strict(),
  z.object({ kind: z.literal("daily"), time: z.string().regex(/^\d{2}:\d{2}(?::\d{2})?$/u), timeZone }).strict(),
  z.object({ kind: z.literal("cron"), expression: z.string().trim().min(1).max(120), timeZone }).strict()
]);
export type AgentScheduleRule = z.infer<typeof AgentScheduleRuleSchema>;

export const AgentScheduleInputSchema = z.object({
  title: z.string().trim().min(1).max(120), prompt: z.string().trim().min(1).max(4000), rule: AgentScheduleRuleSchema
}).strict();
export type AgentScheduleInput = z.infer<typeof AgentScheduleInputSchema>;

export const AgentScheduleUpdateSchema = AgentScheduleInputSchema.partial().refine(
  input => Object.values(input).some(value => value !== undefined), "At least one schedule field must be supplied"
);
export type AgentScheduleUpdate = z.infer<typeof AgentScheduleUpdateSchema>;

export interface AgentScheduleOrigin {
  readonly scope: AgentToolScope;
  readonly sourceEventId: string;
  readonly channelId: string;
  readonly taint: TaintLevel;
  readonly modelPackageId?: string;
}

export interface AgentScheduleRecord extends AgentScheduleInput, AgentScheduleOrigin {
  readonly id: string;
  readonly revision: number;
  readonly scheduledAt: string;
  readonly status: "active" | "completed" | "failed" | "cancelled";
  readonly lastDelivery?: { readonly scheduledAt: string; readonly outcome: "delivered" | "failed"; readonly runId?: string };
}

export type AgentScheduleView = Omit<AgentScheduleRecord, keyof AgentScheduleOrigin | "revision">;
