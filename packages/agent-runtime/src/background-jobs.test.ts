import { expect, it } from "vitest";
import type { AgentBackgroundJobSpec, AgentToolScope } from "@kernelbrand/protocol";
import { ScopedBackgroundJobs } from "./subsystems/background-jobs.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { resolve, promise };
}

const scope: AgentToolScope = { instanceId: "i", target: "live", sessionId: "s", principalId: "owner", principalTrust: "owner_verified", audience: "only_owner" };
it("keeps both UTF-8 streams intact when interleaving splits across a polled boundary", async () => {
  const jobs = new ScopedBackgroundJobs();
  const started = deferred();
  const finish = deferred();
  let write!: Parameters<AgentBackgroundJobSpec["run"]>[0]["write"];
  const { jobId } = jobs.start(scope, { name: "interleaved", async run(producer) {
    write = producer.write;
    started.resolve();
    await finish.promise;
  } });
  await started.promise;
  try {
    const image = Buffer.from("🙂");
    const error = Buffer.from("💡");
    write("stdout", Buffer.from("first:"));
    write("stdout", image.subarray(0, 2));
    write("stderr", error.subarray(0, 2));
    write("stdout", image.subarray(2));
    const first = jobs.readAt(scope, jobId, 0);
    expect(first).toMatchObject({
      chunks: [{ stream: "stdout", text: "first:" }], nextOffset: 6, lossy: false
    });
    expect(jobs.read(scope, jobId)).toEqual(first);
    expect(jobs.read(scope, jobId)).toMatchObject({ chunks: [], nextOffset: 6, lossy: false });
    write("stderr", error.subarray(2));
    write("stderr", Buffer.from("\uFEFF"));
    write("stderr", Buffer.from("!”"));
    const second = jobs.readAt(scope, jobId, first.nextOffset);
    expect(second).toMatchObject({ nextOffset: 21, lossy: false });
    expect(second.chunks.filter(chunk => chunk.stream === "stdout").map(chunk => chunk.text).join("")).toBe("🙂");
    expect(second.chunks.filter(chunk => chunk.stream === "stderr").map(chunk => chunk.text).join("")).toBe("💡\uFEFF!”");
    expect(jobs.read(scope, jobId)).toEqual(second);
  } finally {
    finish.resolve();
    jobs.close();
  }
});

it("keeps the notice when a timeout, canceled wait, or output poll did not receive settlement via wait", async () => {
  const jobs = new ScopedBackgroundJobs();
  const finish = deferred();
  const { jobId } = jobs.start(scope, { name: "later", async run() { await finish.promise; return { exitCode: 0 }; } });
  expect(await jobs.wait(scope, jobId, 0, new AbortController().signal)).toMatchObject({ status: "running", timedOut: true });
  expect(jobs.takeCompletionNotices(scope).inputs).toHaveLength(0);
  finish.resolve();
  await expect.poll(() => jobs.list(scope)[0]?.status).toBe("completed");
  expect(jobs.readAt(scope, jobId, 0)).not.toHaveProperty("outcome");
  expect(jobs.read(scope, jobId)).toMatchObject({ outcome: { exitCode: 0 } });
  expect(await jobs.wait(scope, jobId, 0, new AbortController().signal)).not.toHaveProperty("outcome");
  expect(jobs.takeCompletionNotices(scope).inputs.map(input => input.id)).toContain(jobId);

  const finishCancelled = deferred();
  const cancelled = jobs.start(scope, { name: "cancelled", async run() { await finishCancelled.promise; } });
  const waiter = new AbortController();
  const pending = jobs.wait(scope, cancelled.jobId, 1_000, waiter.signal);
  jobs.cancel(scope, cancelled.jobId);
  expect(jobs.takeCompletionNotices(scope).inputs.map(input => input.id)).not.toContain(cancelled.jobId);
  waiter.abort(new Error("Wait interrupted"));
  await expect(pending).rejects.toThrow("Wait interrupted");
  const notices = jobs.takeCompletionNotices(scope);
  expect(notices.inputs.map(input => input.id)).toEqual([jobId, cancelled.jobId]);
  notices.onIncluded([jobId, cancelled.jobId]);
  expect(jobs.takeCompletionNotices(scope).inputs).toHaveLength(0);
  finishCancelled.resolve();
  jobs.close();
});

it("separates byte observers, model consumption, cancellation and completion acknowledgement", async () => {
  const jobs = new ScopedBackgroundJobs(undefined, 8, 4);
  const gate = deferred();
  const started = deferred();
  const { jobId } = jobs.start(scope, { name: "test", async run({write}) {
    write("stdout", Buffer.from("1234567890")); started.resolve();
    await gate.promise; return { exitCode: 1 };
  } });
  await started.promise;
  expect(jobs.readAt(scope,jobId,0)).toMatchObject({ lossy: true, firstAvailable: 2, nextOffset: 10 });
  expect(jobs.read(scope,jobId).chunks[0]?.text).toBe("34567890");
  expect(jobs.read(scope,jobId).chunks).toEqual([]);
  expect(() => jobs.cancel({ ...scope, principalTrust: "stranger" },jobId)).toThrow();
  expect(await jobs.wait(scope,jobId,1,new AbortController().signal)).toMatchObject({ timedOut: true });
  const waiting = jobs.wait(scope,jobId,5000,new AbortController().signal);
  gate.resolve();
  expect(await waiting).toMatchObject({ status: "failed" });
  expect(jobs.takeCompletionNotices(scope).inputs).toHaveLength(0);
  const second = jobs.start(scope,{ name: "later", async run() { return {}; } });
  await new Promise(resolve => setImmediate(resolve));
  const notice = jobs.takeCompletionNotices(scope);
  expect(notice.inputs.map(x => x.id)).toEqual([second.jobId]);
  notice.onIncluded([second.jobId]);
  expect(jobs.takeCompletionNotices(scope).inputs).toEqual([]);
  jobs.close();
});
it("cancels owned work on disposal and marks an unclaimed journal entry interrupted on restart", async () => {
  const records = new Map<string, ReturnType<ScopedBackgroundJobs["list"]>[number]>();
  const journal = { save: (_: AgentToolScope, r: ReturnType<ScopedBackgroundJobs["list"]>[number]) => { records.set(r.jobId,r); }, list: () => [...records.values()] };
  const jobs = new ScopedBackgroundJobs(journal);
  const ownerLifetime = new AbortController();
  const started = deferred();
  const stopped = deferred();
  jobs.start(scope,{ name: "service", async run({signal}) {
    started.resolve(); signal.addEventListener("abort",() => stopped.resolve(),{once:true}); await stopped.promise;
  } },ownerLifetime.signal);
  await started.promise;
  expect(new ScopedBackgroundJobs(journal).list(scope)[0]?.status).toBe("interrupted");
  ownerLifetime.abort(); await stopped.promise;
  expect(jobs.list(scope)[0]?.status).toBe("cancelled");
});
