import {
  AgentTokenUsageSchema,
  type AgentTokenUsage,
  type AgentUsageEntry,
  type AgentUsageLedger
} from "@kernelbrand/protocol";

export function effectiveRunTokenBudget(current?: number, saved?: number): number | undefined {
  if (current === undefined) return saved;
  return saved === undefined ? current : Math.min(current, saved);
}

/** Nodes own their subtree; siblings share the root circuit breaker. Step IDs survive journal replay. */
export class RunTokenLedger implements AgentUsageLedger {
  private readonly records = new Map<string, AgentUsageEntry>();
  constructor(
    readonly maxRunTokens?: number,
    private readonly parent?: RunTokenLedger
  ) {
    if (maxRunTokens !== undefined && (!Number.isSafeInteger(maxRunTokens) || maxRunTokens < 1))
      throw new RangeError("maxRunTokens must be a positive safe integer");
  }
  fork(): RunTokenLedger {
    return new RunTokenLedger(this.maxRunTokens, this);
  }
  record(entry: AgentUsageEntry): void {
    if (this.records.has(entry.stepId)) return;
    const usage = entry.usage && AgentTokenUsageSchema.parse(entry.usage);
    if (usage && usage.inputTokens + usage.outputTokens !== usage.totalTokens)
      throw new Error("Model token total disagrees with input and output counters");
    const verified = { stepId: entry.stepId, ...(usage ? { usage } : {}) };
    this.records.set(entry.stepId, verified);
    this.parent?.record(verified);
  }
  entries(): AgentUsageEntry[] {
    return structuredClone([...this.records.values()]);
  }
  unmetered(): number {
    return [...this.records.values()].filter((entry) => !entry.usage).length;
  }
  total(): AgentTokenUsage | undefined {
    let sum: AgentTokenUsage | undefined;
    for (const { usage } of this.records.values()) {
      if (!usage) continue;
      sum ??= { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
      sum.inputTokens += usage.inputTokens;
      sum.outputTokens += usage.outputTokens;
      sum.totalTokens += usage.totalTokens;
      for (const key of ["cachedInputTokens", "reasoningTokens"] as const)
        if (usage[key] !== undefined) sum[key] = (sum[key] ?? 0) + usage[key];
    }
    return sum;
  }
  exhausted(): boolean {
    if (this.parent) return this.parent.exhausted();
    return (
      this.maxRunTokens !== undefined &&
      (this.unmetered() > 0 || (this.total()?.totalTokens ?? 0) >= this.maxRunTokens)
    );
  }
}
