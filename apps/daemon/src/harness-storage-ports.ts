import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import type { BackgroundJobJournal, SessionSearchPort } from "@kernelbrand/agent-runtime";
import { readSessionDialogue, searchSessionDialogue, type CoordinatorStorageMutator } from "@kernelbrand/storage";
import { TaintLevelSchema, type AgentToolScope } from "@kernelbrand/protocol";

const scopeKey = (s: AgentToolScope) => JSON.stringify([s.instanceId,s.target,s.sessionId,s.principalId,s.principalTrust,s.audience]);
type JobRecord = ReturnType<BackgroundJobJournal["list"]>[number];
type JobDatabase = CoordinatorStorageMutator["sqlite"];
const localHost = process.platform + ":" + hostname().toLowerCase();
const bootIdentity = process.platform === "linux" ? readProc("/proc/sys/kernel/random/boot_id")?.trim() : undefined;

function readProc(path: string) {
  try { return readFileSync(path, "utf8"); } catch { return undefined; }
}

function processIncarnation(pid: number) {
  if (bootIdentity) {
    const stat = readProc("/proc/" + pid + "/stat");
    if (stat) {
      const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/u);
      if (fields[0] === "Z" || fields[0] === "X") return "exited";
      if (fields[19]) return bootIdentity + ":" + fields[19];
    }
  }
  return pid === process.pid ? String(performance.timeOrigin) : undefined;
}

const localIncarnation = processIncarnation(process.pid)!;
const producerColumns = "p.host producerHost,p.pid producerPid,p.incarnation producerIncarnation";

function producerAlive(row: Record<string, unknown>) {
  const pid = Number(row.producerPid);
  if (typeof row.producerHost !== "string" || typeof row.producerIncarnation !== "string" ||
      !Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fffffff) return false;
  if (row.producerHost !== localHost) return true;
  try { process.kill(pid, 0); } catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
  const actual = processIncarnation(pid);
  return actual === undefined || actual === row.producerIncarnation;
}

function readJobRecord(db: JobDatabase, row: Record<string, unknown>): JobRecord | undefined {
  const status = row.status;
  if (status !== "running" && status !== "cancelled" && status !== "timed_out" && status !== "completed" &&
      status !== "failed" && status !== "interrupted") return undefined;
  const jobId = String(row.jobId);
  const name = String(row.name);
  if (status !== "running") return { jobId, name, status };
  if (producerAlive(row)) return { jobId, name, status, activeElsewhere: true };
  db.prepare("UPDATE background_job_records SET status='interrupted' WHERE job_id=? AND status='running'").run(jobId);
  return { jobId, name, status: "interrupted" };
}

export function createSessionSearchPort(getStorage: () => CoordinatorStorageMutator): SessionSearchPort {
  return {
    search: (scope, query, limit, after) => searchSessionDialogue(getStorage().sqlite, scope, query, limit, after),
    snapshot: (scope, id) => readSessionDialogue(getStorage().sqlite, scope, id)
  };
}

export function harnessStorage(getStorage: () => CoordinatorStorageMutator) {
  const sessionSearch = createSessionSearchPort(getStorage);
  let attached: CoordinatorStorageMutator | undefined;
  const database = () => {
    const storage = getStorage();
    if (storage !== attached) {
      storage.sqlite.prepare(`UPDATE background_job_records SET status='interrupted' WHERE status='running' AND
        NOT EXISTS (SELECT 1 FROM background_job_producers p WHERE p.job_id=background_job_records.job_id)`).run();
      attached = storage;
    }
    return storage.sqlite;
  };
  database();
  const backgroundJobJournal: BackgroundJobJournal = {
    save(scope, record, tail) {
      const db = database();
      db.exec("SAVEPOINT save_job");
      try {
        const previous = tail?.notice ? db.prepare("SELECT status FROM background_job_records WHERE job_id=? AND scope_key=?")
          .get(record.jobId, scopeKey(scope)) : undefined;
        const saved = db.prepare(`INSERT INTO background_job_records(job_id,scope_key,name,status) VALUES(?,?,?,?)
          ON CONFLICT(job_id) DO UPDATE SET status=excluded.status WHERE scope_key=excluded.scope_key`)
          .run(record.jobId,scopeKey(scope),record.name,record.status);
        if (!saved.changes) throw new Error("Job scope mismatch");
        if (record.status === "running") {
          db.prepare("INSERT INTO background_job_producers(job_id,host,pid,incarnation) VALUES(?,?,?,?)")
            .run(record.jobId, localHost, process.pid, localIncarnation);
        } else {
          db.prepare("DELETE FROM background_job_producers WHERE job_id=?").run(record.jobId);
        }
        if (tail) {
          const { notice, taint, ...contents } = tail;
          db.prepare("INSERT OR REPLACE INTO background_job_tails(job_id,tail_json) VALUES(?,?)")
            .run(record.jobId, JSON.stringify(contents));
          if (notice && previous?.status === "running") {
            db.prepare("INSERT INTO background_job_notices(job_id,taint) VALUES(?,?)")
              .run(record.jobId, taint ?? "untrusted_external");
          } else if (!notice) {
            db.prepare("DELETE FROM background_job_notices WHERE job_id=?").run(record.jobId);
          }
        }
        db.exec("RELEASE save_job");
      } catch (error) {
        db.exec("ROLLBACK TO save_job; RELEASE save_job");
        throw error;
      }
    },
    get(scope, id) {
      const db = database();
      const result = db.prepare(`SELECT j.job_id jobId,j.name,j.status,t.tail_json,n.taint noticeTaint,${producerColumns} FROM background_job_records j
        LEFT JOIN background_job_producers p USING(job_id) LEFT JOIN background_job_tails t USING(job_id)
        LEFT JOIN background_job_notices n USING(job_id)
        WHERE j.scope_key=? AND j.job_id=?`).get(scopeKey(scope), id);
      if (!result) throw new Error("Job unavailable in this scope");
      const record = readJobRecord(db, result);
      if (!record) throw new Error("Job unavailable in this scope");
      const report = TaintLevelSchema.safeParse(result.noticeTaint);
      return { record, tail: result.tail_json ? {
        ...JSON.parse(String(result.tail_json)),
        notice: report.success,
        taint: report.success ? report.data : undefined
      } : undefined };
    },
    list(scope) {
      const db = database();
      return db.prepare(`SELECT j.job_id jobId,j.name,j.status,${producerColumns} FROM background_job_records j
        LEFT JOIN background_job_producers p USING(job_id) WHERE j.scope_key=? ORDER BY j.rowid DESC LIMIT 128`)
        .all(scopeKey(scope)).flatMap(row => {
          const record = readJobRecord(db, row);
          return record ? [record] : [];
        });
    },
    pendingNotices(scope) {
      const db = database();
      return db.prepare(`SELECT j.job_id jobId,j.name,j.status,n.taint FROM background_job_notices n
        JOIN background_job_records j USING(job_id) WHERE j.scope_key=? AND j.status!='running' ORDER BY j.rowid LIMIT 128`)
        .all(scopeKey(scope)).flatMap(row => {
          const record = readJobRecord(db, row);
          const taint = TaintLevelSchema.safeParse(row.taint);
          return record ? [{ record, taint: taint.success ? taint.data : "untrusted_external" as const }] : [];
        });
    },
    acknowledgeNotice(scope, id) {
      database().prepare(`DELETE FROM background_job_notices WHERE job_id=? AND
        EXISTS(SELECT 1 FROM background_job_records j WHERE j.job_id=? AND j.scope_key=?)`)
        .run(id, id, scopeKey(scope));
    }
  };
  return { sessionSearch, backgroundJobJournal };
}
