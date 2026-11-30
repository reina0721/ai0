import type { AgentTokenUsage } from "./index.js";
import type { TaintLevel } from "../control-plane/index.js";

export interface SubagentDelegationParams {
  readonly task: string;
  readonly allowedPackages?: readonly string[];
  readonly deniedPackages?: readonly string[];
  readonly allowedTools?: readonly string[];
  readonly allowNetwork?: boolean;
  readonly maxSteps?: number;
  readonly profileId?: string;
  readonly resumeSubagentId?: string;
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  readonly maxDepth?: number;
  readonly workspaceIsolation?: "shared" | "isolated";
}

export interface SubagentDelegationResult {
  readonly subagentId: string;
  readonly summary: string;
  readonly stopReason: string;
  readonly rounds: number;
  readonly toolCallsExecuted: number;
  readonly goalVerification: string;
  readonly structuredOutput?: unknown;
  readonly usage?: AgentTokenUsage;
  readonly changeSetId?: string;
  readonly taint?: TaintLevel;
}

export interface SubagentMailboxMessage {
  readonly messageId: string;
  readonly from: "parent" | "subagent";
  readonly content: string;
  readonly createdAtMs: number;
  readonly taint?: TaintLevel;
  enteredRequestAtMs?: number;
}

export interface BackgroundSubagentRecord {
  readonly subagentId: string;
  readonly parentSessionId: string;
  readonly task: string;
  readonly status: "running" | "completed" | "failed" | "cancelled";
  readonly inbox: readonly SubagentMailboxMessage[];
  readonly outbox: readonly SubagentMailboxMessage[];
  readonly result?: SubagentDelegationResult;
  readonly error?: string;
  readonly startedAtMs: number;
  readonly finishedAtMs?: number;
}

export interface SubagentMailboxResponse {
  readonly sessionId: string;
  readonly subagents: readonly BackgroundSubagentRecord[];
}
