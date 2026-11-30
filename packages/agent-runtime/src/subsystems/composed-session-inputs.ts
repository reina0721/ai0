import { randomUUID } from "node:crypto";
import { SuspendedTurnDecisionError } from "@kernelbrand/agent-core";
import { sameAgentToolScope, type AgentPromptInput, type AgentToolScope } from "@kernelbrand/protocol";

interface ActiveInputs {
  readonly scope: AgentToolScope;
  readonly queued: AgentPromptInput[];
  readonly settled: Promise<void>;
  settle(): void;
}

const scopeKey = (scope: AgentToolScope) => JSON.stringify([
  scope.instanceId, scope.target, scope.sessionId, scope.principalId, scope.principalTrust, scope.audience
]);

function addInput(queue: AgentPromptInput[], text: string, role: "user" | "untrusted_observation"): string {
  const content = text.trim();
  if (!content || content.length > 8000) throw new TypeError("Session input must contain between 1 and 8000 characters");
  if (queue.length >= 16) throw new RangeError("Too many pending session inputs");
  const id = `session_input_${randomUUID()}`;
  queue.push({ id, role, content, source: role === "user" ? "runtime.owner_steer" : "runtime.context_injection",
    ...(role === "untrusted_observation" ? { taint: "untrusted_external" as const } : {}) });
  return id;
}

export class ComposedSessionInputs {
  private readonly active = new Map<string, ActiveInputs>();
  private readonly injected = new Map<string, AgentPromptInput[]>();
  private readonly followups = new Map<string, Promise<unknown>>();

  async track<T>(scope: AgentToolScope | undefined, runId: string, work: () => Promise<T>): Promise<T> {
    if (!scope) return work();
    if (this.active.has(runId)) throw new SuspendedTurnDecisionError("Run already active");
    let settle!: () => void;
    const settled = new Promise<void>(resolve => { settle = resolve; });
    this.active.set(runId, { scope, queued: [], settled, settle });
    let completed = false;
    try {
      const result = await work();
      completed = true;
      return result;
    } finally {
      const remaining = this.active.get(runId)?.queued;
      this.active.delete(runId);
      if (completed && remaining?.length) {
        const key = scopeKey(scope);
        this.injected.set(key, [...(this.injected.get(key) ?? []), ...remaining].slice(-16));
      }
      settle();
    }
  }

  activeRunIds(scope: AgentToolScope): string[] {
    return [...this.active].filter(([, entry]) => sameAgentToolScope(entry.scope, scope)).map(([id]) => id);
  }

  steerRun(runId: string, scope: AgentToolScope, content: string): string | undefined {
    const entry = this.active.get(runId);
    if (!entry || !sameAgentToolScope(entry.scope, scope) || scope.principalTrust !== "owner_verified" || scope.audience !== "only_owner") return undefined;
    return addInput(entry.queued, content, "user");
  }

  inject(scope: AgentToolScope, content: string): string {
    const key = scopeKey(scope);
    const queue = this.injected.get(key) ?? [];
    if (!this.injected.has(key) && this.injected.size >= 256) throw new RangeError("Too many session input queues");
    const id = addInput(queue, content, "untrusted_observation");
    this.injected.set(key, queue);
    return id;
  }

  async waitForIdle(scope: AgentToolScope): Promise<void> {
    while (true) {
      const entries = [...this.active.values()].filter(entry => sameAgentToolScope(entry.scope, scope));
      if (!entries.length) return;
      await Promise.all(entries.map(entry => entry.settled));
    }
  }

  followup<T>(scope: AgentToolScope, work: () => Promise<T>): Promise<T> {
    const key = scopeKey(scope);
    const run = Promise.resolve(this.followups.get(key)).catch(() => undefined)
      .then(() => this.waitForIdle(scope)).then(work);
    this.followups.set(key, run);
    return run.finally(() => {
      if (this.followups.get(key) === run) this.followups.delete(key);
    });
  }

  take(scope: AgentToolScope, runId: string) {
    const key = scopeKey(scope);
    const injected = this.activeRunIds(scope)[0] === runId ? this.injected.get(key) : undefined;
    const queued = this.active.get(runId)?.queued;
    const inputs = [...(queued ?? []), ...(injected ?? [])];
    return {
      inputs,
      persistentIds: inputs.map(input => input.id!),
      onIncluded: (ids: readonly string[]) => {
        for (const queue of [queued, injected]) {
          if (!queue) continue;
          for (let index = queue.length - 1; index >= 0; index--) {
            if (ids.includes(queue[index]!.id!)) queue.splice(index, 1);
          }
        }
        if (!injected?.length && this.injected.get(key) === injected) this.injected.delete(key);
      }
    };
  }

  clear(): void {
    for (const entry of this.active.values()) entry.settle();
    this.active.clear();
    this.injected.clear();
    this.followups.clear();
  }
}
