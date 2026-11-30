import { randomUUID } from "node:crypto";
import { sameAgentToolScope, type AgentBackgroundJobSpec, type AgentToolScope, type TaintLevel } from "@kernelbrand/protocol";

export interface BackgroundJobRecord {
  jobId: string;
  name: string;
  status: "running" | "completed" | "failed" | "cancelled" | "interrupted" | "timed_out";
  activeElsewhere?: true;
}

export interface BackgroundJobTail {
  start: number;
  end: number;
  cursor: number;
  chunks: { stream: "stdout" | "stderr"; start: number; base64: string }[];
  collected: boolean;
  outcome?: unknown;
  notice?: boolean;
  taint?: TaintLevel;
}

interface JobNotice { record: BackgroundJobRecord; taint: TaintLevel; }

export interface BackgroundJobJournal {
  save(scope: AgentToolScope, record: BackgroundJobRecord, tail?: BackgroundJobTail): void;
  get?(scope: AgentToolScope, jobId: string): { record: BackgroundJobRecord; tail?: BackgroundJobTail };
  list(scope: AgentToolScope): BackgroundJobRecord[];
  pendingNotices?(scope: AgentToolScope): JobNotice[];
  acknowledgeNotice?(scope: AgentToolScope, jobId: string): void;
}

interface Job {
  scope: AgentToolScope;
  record: BackgroundJobRecord;
  chunks: { stream: "stdout" | "stderr"; start: number; bytes: Buffer }[];
  start: number;
  end: number;
  cursor: number;
  controller: AbortController;
  settled: Promise<void>;
  finish(): void;
  waiters: number;
  notice: boolean;
  collected: boolean;
  outcome?: unknown;
  taint: TaintLevel;
}

const outputStreams = ["stdout", "stderr"] as const;
type Utf8State = { remaining: number; lower: number; upper: number };

function advanceUtf8(state: Utf8State, byte: number) {
  if (state.remaining && byte >= state.lower && byte <= state.upper) {
    state.remaining--;
    state.lower = 0x80;
    state.upper = 0xbf;
    return;
  }
  state.remaining = byte >= 0xf0 && byte <= 0xf4 ? 3
    : byte >= 0xe0 && byte < 0xf0 ? 2
      : byte >= 0xc2 && byte < 0xe0 ? 1 : 0;
  state.lower = byte === 0xe0 ? 0xa0 : byte === 0xf0 ? 0x90 : 0x80;
  state.upper = byte === 0xed ? 0x9f : byte === 0xf4 ? 0x8f : 0xbf;
}

/** A shared byte cursor can advance only where both streams finish a scalar. */
function lastCompleteOffset(chunks: Job["chunks"], from: number) {
  const states: Record<(typeof outputStreams)[number], Utf8State> = {
    stdout: { remaining: 0, lower: 0x80, upper: 0xbf },
    stderr: { remaining: 0, lower: 0x80, upper: 0xbf }
  };
  let offset = from;
  for (const { stream, start, bytes } of chunks) {
    for (let index = Math.max(0, from - start); index < bytes.length; index++) {
      advanceUtf8(states[stream], bytes[index]!);
      if (!states.stdout.remaining && !states.stderr.remaining) offset = start + index + 1;
    }
  }
  return offset;
}

/** Observers address bytes; only the model reader advances the consumption cursor. */
export class ScopedBackgroundJobs {
  private jobs = new Map<string, Job>();
  constructor(private journal?: BackgroundJobJournal, private liveLimit = 256 * 1024, private settledLimit = 64 * 1024) {}

  start(scope: AgentToolScope, spec: AgentBackgroundJobSpec, lifetime?: AbortSignal, taint: TaintLevel = "untrusted_external", release?: () => void) {
    lifetime?.throwIfAborted();
    if (!spec.name.trim() || spec.name.length > 128) throw new Error("Invalid job name");
    const owned = [...this.jobs.values()].filter(job => sameAgentToolScope(job.scope, scope));
    if (owned.filter(job => job.record.status === "running").length >= 8) throw new Error("Active job limit reached");
    if (owned.length >= 128) {
      const retired = owned.find(job => job.record.status !== "running" && !job.notice);
      if (!retired) throw new Error("Job retention limit reached");
      this.jobs.delete(retired.record.jobId);
    }
    const jobId = randomUUID();
    let finish!: () => void;
    const settled = new Promise<void>(resolve => { finish = resolve; });
    const job: Job = { scope: { ...scope }, record: { jobId, name: spec.name, status: "running" },
      chunks: [], start: 0, end: 0, cursor: 0, controller: new AbortController(), settled, finish,
      waiters: 0, notice: false, collected: false, taint };
    this.journal?.save(scope, job.record);
    this.jobs.set(jobId, job);
    const cancel = () => this.settle(job, "cancelled", undefined, true);
    lifetime?.addEventListener("abort", cancel, { once: true });
    void Promise.resolve().then(() => {
      job.controller.signal.throwIfAborted();
      return spec.run({ signal: job.controller.signal, write: (stream, bytes) => {
        if (job.record.status !== "running" || !bytes.byteLength) return;
        const end = job.end + bytes.byteLength;
        const retained = Buffer.from(bytes.subarray(Math.max(0, bytes.length - this.liveLimit)));
        job.chunks.push({ stream, start: end - retained.length, bytes: retained });
        job.end = end;
        this.trim(job, this.liveLimit);
      } });
    }).then(outcome => {
      const status = outcome && typeof outcome === "object" && "timedOut" in outcome && outcome.timedOut === true ? "timed_out"
        : outcome && typeof outcome === "object" && "exitCode" in outcome && outcome.exitCode !== 0 ? "failed" : "completed";
      this.settle(job, status, outcome);
    }, error =>
      this.settle(job, "failed", { error: String(error instanceof Error ? error.message : error).slice(0, 2048) })
    ).finally(() => { lifetime?.removeEventListener("abort", cancel); release?.(); });
    return { jobId };
  }

  private trim(job: Job, limit: number) {
    job.start = Math.max(0, job.end - limit);
    while (job.chunks.length && job.chunks[0]!.start + job.chunks[0]!.bytes.length <= job.start) job.chunks.shift();
    const first = job.chunks[0];
    if (first && first.start < job.start) {
      first.bytes = Buffer.from(first.bytes.subarray(job.start - first.start));
      first.start = job.start;
    }
  }

  private settle(job: Job, status: BackgroundJobRecord["status"], outcome?: unknown, teardown = false) {
    if (job.record.status !== "running") return;
    job.record = { ...job.record, status };
    if (status === "cancelled") job.controller.abort();
    this.trim(job, this.settledLimit);
    // A producer can return a receipt, but cannot bypass output retention with a large terminal value.
    try {
      const serialized = JSON.stringify(outcome);
      job.outcome = serialized && Buffer.byteLength(serialized) <= this.settledLimit ? JSON.parse(serialized) : undefined;
    } catch { job.outcome = undefined; }
    job.notice = !teardown;
    try { this.persistTail(job); } finally { job.finish(); }
  }

  private persistTail(job: Job) {
    this.journal?.save(job.scope, job.record, { start: job.start, end: job.end, cursor: job.cursor,
      chunks: job.chunks.map(({stream,start,bytes}) => ({stream,start,base64: bytes.toString("base64")})),
      collected: job.collected, outcome: job.outcome, notice: job.notice, taint: job.taint });
  }

  list(scope: AgentToolScope): BackgroundJobRecord[] {
    const rows = new Map((this.journal?.list(scope) ?? []).map(record => [record.jobId, record.status === "running" && !record.activeElsewhere
      ? { ...record, status: "interrupted" as const } : record]));
    for (const job of this.jobs.values()) if (sameAgentToolScope(job.scope, scope)) rows.set(job.record.jobId, { ...job.record });
    return [...rows.values()];
  }

  private owned(scope: AgentToolScope, id: string): Job {
    const live = this.jobs.get(id);
    if (live) {
      if (!sameAgentToolScope(live.scope, scope)) throw new Error("Job unavailable in this scope");
      return live;
    }
    const archived = this.journal?.get?.(scope, id);
    if (!archived) throw new Error("Job unavailable in this scope");
    if (archived.record.status === "running") throw new Error("Job is running in another Daemon");
    const tail = archived.tail;
    return { scope, record: archived.record, start: tail?.start ?? 0, end: tail?.end ?? 0, cursor: tail?.cursor ?? 0,
      chunks: tail?.chunks.map(c => ({stream:c.stream,start:c.start,bytes:Buffer.from(c.base64,"base64")})) ?? [],
      collected: tail?.collected ?? false, outcome: tail?.outcome, controller: new AbortController(), settled: Promise.resolve(),
      finish() {}, waiters: 0, notice: tail?.notice === true, taint: tail?.taint ?? "untrusted_external" } satisfies Job;
  }

  readAt(scope: AgentToolScope, id: string, offset: number) {
    return this.page(this.owned(scope, id), offset);
  }

  private page(job: Job, offset: number) {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > job.end) throw new RangeError("Invalid job offset");
    const from = Math.max(offset, job.start);
    const chunks: { stream: "stdout" | "stderr"; text: string }[] = [];
    const decoders = {
      stdout: new TextDecoder("utf-8", { ignoreBOM: true }),
      stderr: new TextDecoder("utf-8", { ignoreBOM: true })
    };
    const nextOffset = job.record.status === "running" ? lastCompleteOffset(job.chunks, from) : job.end;
    for (const {stream, start, bytes} of job.chunks) {
      if (start >= nextOffset || start + bytes.length <= from) continue;
      const text = decoders[stream].decode(bytes.subarray(Math.max(0, from - start), Math.min(bytes.length, nextOffset - start)), { stream: true });
      if (text) chunks.push({stream,text});
    }
    for (const stream of outputStreams) {
      const text = decoders[stream].decode();
      if (text) chunks.push({stream,text});
    }
    return { ...job.record, chunks, firstAvailable: job.start, nextOffset,
      lossy: offset < job.start || job.record.status === "interrupted" };
  }

  read(scope: AgentToolScope, id: string) {
    return this.consume(this.owned(scope, id), false);
  }

  private consume(job: Job, collectedByWait: boolean) {
    const { cursor, collected, notice } = job;
    const page = this.page(job, cursor);
    job.cursor = page.nextOffset;
    const firstSettlement = job.record.status !== "running" && !collected;
    if (firstSettlement) {
      job.collected = true;
      if (collectedByWait) job.notice = false;
    }
    if (job.record.status !== "running") {
      try { this.persistTail(job); } catch (error) {
        Object.assign(job, { cursor, collected, notice });
        throw error;
      }
    }
    return { ...page, ...(firstSettlement ? { outcome: job.outcome ?? { status: job.record.status } } : {}) };
  }

  async wait(scope: AgentToolScope, id: string, timeoutMs: number, signal: AbortSignal) {
    const job = this.owned(scope, id);
    signal.throwIfAborted();
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 300_000) throw new RangeError("Invalid wait timeout");
    if (job.record.status !== "running") return this.consume(job, true);
    job.waiters++;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: (() => void) | undefined;
    try {
      await Promise.race([job.settled, new Promise<void>((resolve, reject) => {
        timer = setTimeout(resolve, timeoutMs);
        abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
      })]);
      signal.throwIfAborted();
      return job.record.status === "running" ? { ...job.record, timedOut: true } : this.consume(job, true);
    } finally {
      clearTimeout(timer);
      if (abort) signal.removeEventListener("abort", abort);
      job.waiters--;
    }
  }

  cancel(scope: AgentToolScope, id: string) {
    const job = this.owned(scope, id);
    this.settle(job, "cancelled");
    return { ...job.record };
  }

  takeCompletionNotices(scope: AgentToolScope) {
    const saved = this.journal?.pendingNotices?.(scope);
    const ready = saved ? saved.filter(({ record }) => !this.jobs.get(record.jobId)?.waiters)
      : [...this.jobs.values()].filter(job => job.notice && !job.waiters && sameAgentToolScope(job.scope, scope));
    return { inputs: ready.map(job => ({ id: job.record.jobId, source: "agent.background_jobs", version: "1",
      role: "untrusted_observation" as const, taint: job.taint, content: "Background job " + job.record.jobId + " " + job.record.status })),
      onIncluded: (ids: readonly string[]) => {
        for (const { record } of ready) {
          if (!ids.includes(record.jobId)) continue;
          this.journal?.acknowledgeNotice?.(scope, record.jobId);
          const live = this.jobs.get(record.jobId);
          if (live) live.notice = false;
        }
      } };
  }

  close(scope?: AgentToolScope) {
    for (const [id, job] of this.jobs) if (!scope || sameAgentToolScope(scope, job.scope)) {
      this.settle(job, "cancelled", undefined, true);
      this.jobs.delete(id);
    }
  }
}
