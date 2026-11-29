export interface SubagentDelegationResult {
  readonly summary: string;
  readonly stopReason: string;
  readonly rounds: number;
  readonly toolCallsExecuted: number;
  readonly goalVerification: string;
}

export interface SubagentMailboxMessage {
  readonly messageId: string;
  readonly from: "parent" | "subagent";
  readonly content: string;
  readonly createdAtMs: number;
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
