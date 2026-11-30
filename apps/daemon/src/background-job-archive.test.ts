import { mkdtempSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentToolScope } from "@kernelbrand/protocol";
import { expect, it } from "vitest";
import { createDefaultDaemonRuntime } from "./index.js";

it("reopens a Daemon with scoped job tail offsets and a once-consumable outcome", async () => {
  const root = mkdtempSync(join(tmpdir(), "kernelbrand-background-job-archive-"));
  const open = () => createDefaultDaemonRuntime({ instanceDir: join(root, "jobs.agent"), ownerMasterToken: "job-archive-fixture" });
  let runtime = open();
  const owner = {
    sessionId: "session:job-archive", principalId: "owner:local",
    principalTrust: "owner_verified" as const, audience: "only_owner" as const
  };
  const scope = runtime.liveAgent.createToolScope(owner);
  const outcome = { exitCode: 0, preview: { changeSetId: "scoped-preview" } };
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  try {
    const { jobId } = runtime.liveAgent.backgroundJobs.start(scope, { name: "workspace.run_command", async run({ write }) {
      write("stdout", Buffer.from("begin"));
      await gate;
      write("stderr", Buffer.from("尾声"));
      return outcome;
    } });
    await expect.poll(() => runtime.liveAgent.backgroundJobs.readAt(scope, jobId, 0).nextOffset).toBe(5);
    expect(runtime.liveAgent.backgroundJobs.read(scope, jobId)).toMatchObject({ nextOffset: 5 });
    const db = runtime.storage.sqlite;
    const producer = db.prepare("SELECT host,pid FROM background_job_producers WHERE job_id=?").get(jobId);
    if (typeof producer?.host !== "string" || typeof producer.pid !== "number") throw new Error("Missing job producer identity");
    const exited = spawnSync(process.execPath, ["--version"], { stdio: "ignore", windowsHide: true });
    expect(exited.status).toBe(0);
    for (const id of ["stale-process", "legacy-process", "dead-process"]) {
      db.prepare(`INSERT INTO background_job_records(job_id,scope_key,name,status)
        SELECT ?,scope_key,?,'running' FROM background_job_records WHERE job_id=?`).run(id, id, jobId);
    }
    db.prepare("INSERT INTO background_job_producers(job_id,host,pid,incarnation) VALUES(?,?,?,?)")
      .run("stale-process", producer.host, producer.pid, "expired-incarnation");
    db.prepare("INSERT INTO background_job_producers(job_id,host,pid,incarnation) VALUES(?,?,?,?)")
      .run("dead-process", producer.host, exited.pid, "terminated-incarnation");
    const observer = open();
    try {
      const records = observer.liveAgent.backgroundJobs.list(scope);
      expect(records.find(record => record.jobId === jobId)).toEqual({
        jobId, name: "workspace.run_command", status: "running", activeElsewhere: true
      });
      expect(records.filter(record => record.jobId !== jobId).map(record => record.status)).toEqual([
        "interrupted", "interrupted", "interrupted"
      ]);
      expect(() => observer.liveAgent.backgroundJobs.readAt(scope, jobId, 0)).toThrow("Job is running in another Daemon");
      expect(runtime.liveAgent.backgroundJobs.list(scope).find(record => record.jobId === jobId)?.status).toBe("running");
    } finally {
      await observer.close();
    }
    finish();
    await expect.poll(() => runtime.liveAgent.backgroundJobs.list(scope).find(record => record.jobId === jobId)?.status).toBe("completed");
    await runtime.close();
    runtime = open();

    const forbidden: AgentToolScope[] = [
      { ...scope, instanceId: "other" }, { ...scope, target: "sandbox" },
      { ...scope, sessionId: "session:other" }, { ...scope, principalId: "owner:other" },
      { ...scope, principalTrust: "stranger" }, { ...scope, audience: "public_all" }
    ];
    for (const scopeAttempt of forbidden) {
      expect(runtime.liveAgent.backgroundJobs.list(scopeAttempt)).toEqual([]);
      expect(runtime.liveAgent.backgroundJobs.takeCompletionNotices(scopeAttempt).inputs).toEqual([]);
      expect(() => runtime.liveAgent.backgroundJobs.readAt(scopeAttempt, jobId, 0)).toThrow("Job unavailable in this scope");
      expect(() => runtime.liveAgent.backgroundJobs.read(scopeAttempt, jobId)).toThrow("Job unavailable in this scope");
    }
    const observed = runtime.liveAgent.backgroundJobs.readAt(scope, jobId, 0);
    expect(observed).toMatchObject({ nextOffset: 11, chunks: [{ stream: "stdout", text: "begin" }, { stream: "stderr", text: "尾声" }] });
    for (const detail of ["cursor", "outcome", "preview"]) expect(observed).not.toHaveProperty(detail);
    expect(runtime.liveAgent.backgroundJobs.takeCompletionNotices(scope).inputs.map(input => input.id)).toEqual([jobId]);
    expect(await runtime.liveAgent.backgroundJobs.wait(scope, jobId, 0, new AbortController().signal)).toMatchObject({
      nextOffset: 11, chunks: [{ stream: "stderr", text: "尾声" }], outcome
    });
    expect(runtime.liveAgent.backgroundJobs.takeCompletionNotices(scope).inputs).toHaveLength(0);
    const reported = runtime.liveAgent.backgroundJobs.start(scope, { name: "notice-only", async run() {} });
    await expect.poll(() => runtime.liveAgent.backgroundJobs.list(scope).find(record => record.jobId === reported.jobId)?.status).toBe("completed");
    const notices = runtime.liveAgent.backgroundJobs.takeCompletionNotices(scope);
    expect(notices.inputs.map(input => input.id)).toEqual([reported.jobId]);
    notices.onIncluded([reported.jobId]);
    await runtime.close();
    runtime = open();
    const consumed = runtime.liveAgent.backgroundJobs.read(scope, jobId);
    expect(consumed).toMatchObject({ nextOffset: 11, chunks: [] });
    expect(consumed).not.toHaveProperty("outcome");
    expect(runtime.liveAgent.backgroundJobs.takeCompletionNotices(scope).inputs).toHaveLength(0);
  } finally {
    finish();
    await runtime.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
