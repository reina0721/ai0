import { randomUUID } from "node:crypto";
import {
  AgentScheduleInputSchema, AgentScheduleUpdateSchema, TaintLevelSchema,
  type AgentScheduleInput, type AgentScheduleOrigin, type AgentScheduleRecord, type AgentScheduleUpdate,
  type AgentScheduleView, type AgentToolScope
} from "@kernelbrand/protocol";
import { nextScheduleTime } from "./schedule-time.js";

interface DueSchedule { id: string; dueMs: number; revision: number }

export interface AgentScheduleStore {
  insert(record: AgentScheduleRecord): void;
  list(scope: AgentToolScope): AgentScheduleRecord[];
  load(scope: AgentToolScope, id: string): AgentScheduleRecord | undefined;
  update(record: AgentScheduleRecord, resetDue: boolean): boolean;
  upcoming(): DueSchedule[];
  claim(id: string, revision: number, now: number, token: string): { record: AgentScheduleRecord; attempts: number } | undefined;
  settle(record: AgentScheduleRecord, token: string, dueMs: number, attempts: number): boolean;
  release(id: string, token: string): void;
}

class DueHeap {
  private readonly entries: DueSchedule[] = [];

  constructor(items: readonly DueSchedule[]) {
    for (const item of items) {
      const entries = this.entries;
      let index = entries.length;
      entries.push(item);
      while (index > 0) {
        const parent = Math.floor((index - 1) / 2);
        if (entries[parent]!.dueMs <= item.dueMs) break;
        entries[index] = entries[parent]!;
        index = parent;
      }
      entries[index] = item;
    }
  }

  first() { return this.entries[0]; }

  pop(): DueSchedule | undefined {
    const head = this.first();
    const tail = this.entries.pop();
    if (!head || !tail || this.entries.length === 0) return head;
    let index = 0;
    const items = this.entries;
    for (;;) {
      const left = index * 2 + 1;
      const right = left + 1;
      if (left >= items.length) break;
      const child = right < items.length && items[right]!.dueMs < items[left]!.dueMs ? right : left;
      if (tail.dueMs <= items[child]!.dueMs) break;
      items[index] = items[child]!;
      index = child;
    }
    items[index] = tail;
    return head;
  }
}

function view(record: AgentScheduleRecord): AgentScheduleView {
  const { scope: _scope, sourceEventId: _source, channelId: _channel, taint: _taint,
    modelPackageId: _modelPackage, revision: _revision, ...visible } = record;
  return visible;
}

export class HostScheduler {
  private controller?: AbortController;
  private alarm?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;
  private claim?: { store: AgentScheduleStore; id: string; token: string };

  constructor(
    private readonly storage: () => AgentScheduleStore,
    private readonly deliver: (record: AgentScheduleRecord, signal: AbortSignal) => Promise<{ runId: string }>,
    private readonly now: () => number = Date.now
  ) {}

  start(): void {
    this.controller ??= new AbortController();
    this.refresh();
  }

  async stop(): Promise<void> {
    this.pause();
    await this.running;
  }

  hasPendingDispatch(): boolean { return this.running !== undefined; }

  pause(): void {
    this.controller?.abort();
    this.controller = undefined;
    if (this.alarm !== undefined) clearTimeout(this.alarm);
    this.alarm = undefined;
    if (this.claim) {
      this.claim.store.release(this.claim.id, this.claim.token);
      this.claim = undefined;
    }
  }

  refresh(): void {
    if (this.alarm !== undefined) clearTimeout(this.alarm);
    this.alarm = undefined;
    if (!this.controller || this.running) return;
    const next = new DueHeap(this.storage().upcoming()).first();
    if (!next) return;
    this.alarm = setTimeout(() => { void this.deliverDue().catch(() => undefined); },
      Math.max(10, Math.min(2_147_483_647, next.dueMs - this.now())));
    this.alarm.unref();
  }

  create(origin: AgentScheduleOrigin, input: AgentScheduleInput): AgentScheduleView {
    const parsed = AgentScheduleInputSchema.parse(input);
    const record: AgentScheduleRecord = { ...parsed, ...origin, id: `sched_${randomUUID()}`, revision: 1, status: "active",
      scheduledAt: new Date(nextScheduleTime(parsed.rule, this.now())!).toISOString() };
    this.storage().insert(record);
    this.refresh();
    return view(record);
  }

  list(scope: AgentToolScope): AgentScheduleView[] { return this.storage().list(scope).map(view); }

  update(scope: AgentToolScope, id: string, input: AgentScheduleUpdate, taint: AgentScheduleOrigin["taint"]): AgentScheduleView {
    const store = this.storage();
    const existing = store.load(scope, id);
    if (!existing || existing.status !== "active") throw new Error("Active schedule unavailable");
    const patch = AgentScheduleUpdateSchema.parse(input);
    const resetDue = patch.rule !== undefined;
    const next: AgentScheduleRecord = { ...existing, ...patch, revision: existing.revision + 1,
      taint: TaintLevelSchema.options.indexOf(taint) > TaintLevelSchema.options.indexOf(existing.taint) ? taint : existing.taint,
      scheduledAt: patch.rule ? new Date(nextScheduleTime(patch.rule, this.now())!).toISOString() : existing.scheduledAt };
    if (!store.update(next, resetDue)) throw new Error("Schedule changed or is being delivered");
    this.refresh();
    return view(next);
  }

  delete(scope: AgentToolScope, id: string): boolean {
    const store = this.storage();
    const existing = store.load(scope, id);
    if (!existing || existing.status === "cancelled") return false;
    if (!store.update({ ...existing, status: "cancelled", revision: existing.revision + 1 }, false)) {
      throw new Error("Schedule changed or is being delivered");
    }
    this.refresh();
    return true;
  }

  deliverDue(): Promise<void> {
    if (!this.controller) return Promise.resolve();
    if (this.running) return this.running;
    const signal = this.controller.signal;
    this.running = this.drain(signal).finally(() => { this.running = undefined; this.refresh(); });
    return this.running;
  }

  private async drain(signal: AbortSignal): Promise<void> {
    const store = this.storage();
    const heap = new DueHeap(store.upcoming());
    while (!signal.aborted) {
      const next = heap.first();
      if (!next || next.dueMs > this.now()) return;
      heap.pop();
      const token = randomUUID();
      const claim = store.claim(next.id, next.revision, this.now(), token);
      if (!claim) continue;
      this.claim = { store, id: next.id, token };
      let delivered: { runId: string } | undefined;
      try { delivered = await this.deliver(claim.record, signal); }
      catch { /* Retry unfulfilled deliveries within their existing occurrence. */ }
      if (signal.aborted) return;
      this.claim = undefined;
      const previous = Date.parse(claim.record.scheduledAt);
      if (!delivered && claim.attempts < 2) {
        store.settle({ ...claim.record, revision: claim.record.revision + 1 }, token, this.now() + 1000 * 2 ** claim.attempts, claim.attempts + 1);
        continue;
      }
      const nextTime = nextScheduleTime(claim.record.rule, this.now(), previous);
      const settled: AgentScheduleRecord = { ...claim.record, revision: claim.record.revision + 1,
        status: nextTime !== undefined ? "active" : delivered ? "completed" : "failed",
        scheduledAt: new Date(nextTime ?? previous).toISOString(),
        lastDelivery: { scheduledAt: claim.record.scheduledAt, outcome: delivered ? "delivered" : "failed", ...(delivered ?? {}) } };
      store.settle(settled, token, nextTime ?? previous, 0);
    }
  }
}
