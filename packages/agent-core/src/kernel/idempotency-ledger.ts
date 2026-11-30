import { createHash } from "node:crypto";
import type { AgentToolResult } from "@kernelbrand/protocol";

export function pendingToolReconciliation(code = "TOOL_OUTCOME_UNKNOWN", error?: string): AgentToolResult {
  return { status: "unverified", value: { execution: "unknown", reconciliation: "required", code, ...(error ? { error } : {}) } };
}

export function requiresToolReconciliation(result: AgentToolResult): boolean {
  if (result.status !== "unverified" || typeof result.value !== "object" || result.value === null) return false;
  return "execution" in result.value && result.value.execution === "unknown" &&
    "reconciliation" in result.value && result.value.reconciliation === "required";
}

export interface ExecutionIdempotencyEntry {
  readonly idempotencyKey: string;
  readonly scopeId: string;
  readonly stepIndex: number;
  readonly callOrdinal: number;
  readonly toolName: string;
  readonly inputHash: string;
  readonly result: AgentToolResult;
  readonly recordedAtStep: number;
}

export interface ExecutionIdempotencyStorePort {
  get(idempotencyKey: string): ExecutionIdempotencyEntry | undefined;
  set(entry: ExecutionIdempotencyEntry): void;
  listByScope?(scopeId: string): readonly ExecutionIdempotencyEntry[];
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  if (value !== null && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    const out: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(rec).sort()) {
      if (rec[key] !== undefined) {
        out[key] = canonicalizeValue(rec[key]);
      }
    }
    return out;
  }
  return value;
}

export function computeToolInputDigest(input: unknown): string {
  const serialized = JSON.stringify(canonicalizeValue(input ?? null));
  return createHash("sha256").update(serialized).digest("hex").slice(0, 32);
}

/**
 * Computes a step-exact replay coordinate key:
 * - Crash-recovery replay of `(scopeId, stepIndex, callOrdinal, toolName, inputHash)` hits 100% deterministically;
 * - Live progression calling the same tool (e.g. `pnpm test`) at Step 0 and again at Step 2 after an edit
 *   produces distinct keys (`step:0` vs `step:2`) and NEVER replays stale test results.
 */
export function computeToolIdempotencyKey(
  scopeId: string,
  toolName: string,
  input: unknown,
  coord: { stepIndex?: number; callOrdinal?: number } = {}
): { idempotencyKey: string; inputHash: string; stepIndex: number; callOrdinal: number } {
  const inputHash = computeToolInputDigest(input);
  const stepIndex = coord.stepIndex ?? 0;
  const callOrdinal = coord.callOrdinal ?? 0;
  return {
    idempotencyKey: `${scopeId}::step:${stepIndex}::ord:${callOrdinal}::${toolName}::${inputHash}`,
    inputHash,
    stepIndex,
    callOrdinal
  };
}

/**
 * Durable-execution idempotency ledger for side-effecting tool invocations.
 * Prevents duplicate external side effects when a crashed multi-step loop or background task
 * replays from an earlier checkpoint cursor.
 */
export class ExecutionIdempotencyLedger implements ExecutionIdempotencyStorePort {
  private readonly memoryEntries = new Map<string, ExecutionIdempotencyEntry>();
  private replayHits = 0;

  constructor(private readonly backingStore?: ExecutionIdempotencyStorePort) {}

  get totalReplayHits(): number {
    return this.replayHits;
  }

  get(idempotencyKey: string): ExecutionIdempotencyEntry | undefined {
    const cached = this.memoryEntries.get(idempotencyKey);
    if (cached) return structuredClone(cached);
    const persisted = this.backingStore?.get(idempotencyKey);
    if (persisted) {
      this.memoryEntries.set(idempotencyKey, structuredClone(persisted));
      return structuredClone(persisted);
    }
    return undefined;
  }

  lookupAndCountReplay(idempotencyKey: string): ExecutionIdempotencyEntry | undefined {
    const found = this.get(idempotencyKey);
    if (found) {
      this.replayHits += 1;
    }
    return found;
  }

  set(entry: ExecutionIdempotencyEntry): void {
    const cloned = structuredClone(entry);
    this.backingStore?.set(cloned);
    this.memoryEntries.set(entry.idempotencyKey, cloned);
  }

  listByScope(scopeId: string): readonly ExecutionIdempotencyEntry[] {
    if (this.backingStore?.listByScope) {
      return this.backingStore.listByScope(scopeId);
    }
    const prefix = `${scopeId}::`;
    const out: ExecutionIdempotencyEntry[] = [];
    for (const [key, val] of this.memoryEntries.entries()) {
      if (key.startsWith(prefix)) {
        out.push(structuredClone(val));
      }
    }
    return out;
  }
}
