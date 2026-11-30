import { randomUUID } from "node:crypto";
import { closeSync, fchmodSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { checkPrivateTree, resolveProductDataDirectory, validateDataDirectory } from "../../../../scripts/data-directory.mjs";
import { loadProductConfig } from "../../../../scripts/product-config.mjs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sameAgentToolScope, type AgentToolScope } from "@kernelbrand/protocol";
import { sha256Hex } from "./file-policy.js";
import { readWorkspaceImage, resolveWorkspaceMutationPath, tryLstat, type FileImage, type FileOperation, type WorkspaceChangePlan } from "./workspace-change-plan.js";

const previewLifetimeMs = 30 * 60 * 1000;
const previewLimit = 24;
const sharingRetryDelays = [16, 32, 64, 128, 256, 512];
const sharingRetrySignals = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));

interface StoredPreview {
  scope: AgentToolScope;
  plan: WorkspaceChangePlan;
}

interface Journal {
  version: 1;
  status: "applying" | "committed";
  attempted: number;
  operations: readonly FileOperation[];
  newDirectories: string[];
  id: string;
  changeSetId?: string;
}

export class WorkspaceTransactionConflict extends Error {
  constructor(readonly paths: string[]) {
    super(`Workspace changed during transaction recovery: ${paths.join(", ")}. Recovery data is retained.`);
  }
}

function fsyncDirectory(path: string): void {
  if (process.platform === "win32") return;
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function writeSynced(path: string, content: string, mode: number): void {
  const fd = openSync(path, "wx", mode);
  try {
    writeFileSync(fd, content, "utf8");
    if (process.platform !== "win32") fchmodSync(fd, mode);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function retrySharingViolation<T>(operation: () => T): T {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return operation();
    } catch (error) {
      const delay = sharingRetryDelays[attempt];
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== "win32" || delay === undefined || !["EPERM", "EBUSY", "EACCES"].includes(code ?? "")) {
        throw error;
      }
      Atomics.wait(sharingRetrySignals, 0, 0, delay);
    }
  }
}

function unlinkIfPresent(path: string): void {
  try {
    retrySharingViolation(() => unlinkSync(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function storeJournal(path: string, journal: Journal): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeSynced(temporary, JSON.stringify(journal), 0o600);
    retrySharingViolation(() => renameSync(temporary, path));
    fsyncDirectory(dirname(path));
  } finally {
    unlinkIfPresent(temporary);
  }
}

type State = { sha256: string; mode: number } | null;

function matches(current: State, expected: State): boolean {
  if (!current || !expected) return current === expected;
  return current.sha256 === expected.sha256 && (process.platform === "win32" || current.mode === expected.mode);
}

export interface WorkspaceTransactionOptions {
  stateRoot?: string;
  beforeOperation?: (index: number) => void;
}

/** Uses the OS SQLite write lock to serialize workspace writers across extension instances and processes. */
export class WorkspaceTransaction {
  private readonly projectRoot = loadProductConfig().projectRoot;
  private readonly directory: string;
  private readonly journalPath: string;

  constructor(private readonly root: string, private readonly options: WorkspaceTransactionOptions = {}) {
    const override = options.stateRoot ?? process.env.KERNELBRAND_WORKSPACE_STATE_DIR?.trim();
    const stateRoot = override || join(resolveProductDataDirectory(), "workspace-transactions");
    this.directory = resolve(stateRoot, sha256Hex(root));
    this.journalPath = join(this.directory, "journal.json");
  }

  private withLock<T>(run: (database: DatabaseSync) => T, recoverWorkspace = true): T {
    validateDataDirectory(this.directory, this.projectRoot);
    checkPrivateTree(this.directory);
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const database = new DatabaseSync(join(this.directory, "lock.sqlite"));
    try {
      database.exec(`
        PRAGMA busy_timeout=3000;
        PRAGMA secure_delete=ON;
        CREATE TABLE IF NOT EXISTS workspace_previews (
          id TEXT PRIMARY KEY,
          expires_at INTEGER NOT NULL,
          body TEXT NOT NULL
        );
        BEGIN IMMEDIATE;
      `);
      if (recoverWorkspace) this.recoverBeforeWork(database);
      const result = run(database);
      if (recoverWorkspace) this.recoverCommitted(database);
      database.exec("COMMIT;");
      return result;
    } finally {
      database.close();
    }
  }

  recover(): void {
    if (tryLstat(this.journalPath)) this.withLock(() => undefined);
  }

  commit(operations: readonly FileOperation[], signal: AbortSignal): void {
    this.withLock(database => this.commitLocked(database, operations, signal));
  }

  savePreview(scope: AgentToolScope, plan: WorkspaceChangePlan) {
    return this.withLock(database => {
      const now = Date.now();
      database.prepare("DELETE FROM workspace_previews WHERE expires_at <= ?").run(now);
      const count = database.prepare("SELECT count(*) AS count FROM workspace_previews").get();
      if (Number(count?.count) >= previewLimit) throw new Error("Too many change sets awaiting confirmation");
      const changeSetId = randomUUID();
      database.prepare("INSERT INTO workspace_previews (id, expires_at, body) VALUES (?, ?, ?)").run(
        changeSetId, now + previewLifetimeMs, JSON.stringify({ scope, plan })
      );
      return { changeSetId, files: plan.files };
    }, false);
  }

  viewPreview(scope: AgentToolScope, changeSetId: string) {
    return this.withLock(database => ({
      changeSetId, files: this.readPreview(database, scope, changeSetId).files
    }), false);
  }

  applyPreview(scope: AgentToolScope, changeSetId: string, signal: AbortSignal) {
    return this.withLock(database => {
      const plan = this.readPreview(database, scope, changeSetId);
      this.commitLocked(database, plan.operations, signal, changeSetId);
      return { changeSetId, paths: plan.operations.map(operation => operation.path) };
    });
  }

  private readPreview(database: DatabaseSync, scope: AgentToolScope, changeSetId: string): WorkspaceChangePlan {
    const preview = database.prepare("SELECT body FROM workspace_previews WHERE id = ? AND expires_at > ?").get(changeSetId, Date.now());
    const draft = preview && JSON.parse(String(preview.body)) as StoredPreview;
    if (!draft || !sameAgentToolScope(scope, draft.scope)) {
      throw new Error("Workspace change set is unavailable in this session");
    }
    return draft.plan;
  }

  private recoverBeforeWork(database: DatabaseSync): void {
    const journal = this.readJournal();
    if (!journal) return;
    if (journal.status === "applying") this.rollBack(journal);
    else this.recoverCommitted(database);
  }

  private recoverCommitted(database: DatabaseSync): void {
    let journal = this.readJournal();
    // Keep the committed marker until preview consumption is durable. Another
    // holder may complete recovery while this connection reacquires its lock.
    while (journal?.status === "committed") {
      if (journal.changeSetId) database.prepare("DELETE FROM workspace_previews WHERE id = ?").run(journal.changeSetId);
      const committedId = journal.id;
      database.exec("COMMIT; BEGIN IMMEDIATE;");
      journal = this.readJournal();
      if (journal?.id === committedId) {
        this.clearJournal();
        return;
      }
    }
    if (journal?.status === "applying") this.rollBack(journal);
  }

  private commitLocked(database: DatabaseSync, operations: readonly FileOperation[], signal: AbortSignal, changeSetId?: string): void {
    for (const operation of operations) {
      if (!matches(readWorkspaceImage(this.root, operation.path), operation.before)) {
        throw new Error(`Workspace changed since preview: ${operation.path}`);
      }
    }
    signal.throwIfAborted();
    const journal: Journal = {
      id: randomUUID(), version: 1, status: "applying", attempted: 0, operations, newDirectories: [], changeSetId
    };
    storeJournal(this.journalPath, journal);
    try {
      for (const [index, operation] of operations.entries()) {
        signal.throwIfAborted();
        this.options.beforeOperation?.(index);
        if (!matches(readWorkspaceImage(this.root, operation.path), operation.before)) {
          throw new Error(`Workspace changed during commit: ${operation.path}`);
        }
        journal.attempted = index + 1;
        storeJournal(this.journalPath, journal);
        this.writeOperation(journal, operation.path, operation.before, operation.after);
        if (!matches(readWorkspaceImage(this.root, operation.path), operation.after)) {
          throw new Error(`Post-write integrity verification mismatch: ${operation.path}`);
        }
      }
      signal.throwIfAborted();
      journal.status = "committed";
      storeJournal(this.journalPath, journal);
    } catch (error) {
      this.recoverBeforeWork(database);
      throw error;
    }
  }

  private writeOperation(journal: Journal, path: string, before: FileImage | null, after: FileImage | null): void {
    const { absolutePath } = resolveWorkspaceMutationPath(this.root, path);
    const publish = (mutate: (target: string) => void) => retrySharingViolation(() => {
      const target = resolveWorkspaceMutationPath(this.root, path).absolutePath;
      if (target !== absolutePath || !matches(readWorkspaceImage(this.root, path), before)) {
        throw new Error(`Workspace changed during write: ${path}`);
      }
      mutate(target);
    });
    if (!after) {
      publish(unlinkSync);
      fsyncDirectory(dirname(absolutePath));
      return;
    }
    this.makeParents(journal, path);
    const temporary = this.stagedPath(journal, absolutePath);
    try {
      writeSynced(temporary, after.content, after.mode);
      publish(target => {
        if (before) renameSync(temporary, target);
        else linkSync(temporary, target);
      });
      fsyncDirectory(dirname(absolutePath));
    } finally {
      unlinkIfPresent(temporary);
    }
  }

  private makeParents(journal: Journal, path: string): void {
    const parts = path.split("/").slice(0, -1);
    for (const index of parts.keys()) {
      const directory = parts.slice(0, index + 1).join("/");
      const { absolutePath } = resolveWorkspaceMutationPath(this.root, directory);
      if (tryLstat(absolutePath)) continue;
      if (!journal.newDirectories.includes(directory)) {
        journal.newDirectories.push(directory);
        storeJournal(this.journalPath, journal);
      }
      mkdirSync(absolutePath);
      fsyncDirectory(dirname(absolutePath));
    }
  }

  private stagedPath(journal: Journal, path: string): string {
    return join(dirname(path), `.kernelbrand-stage-${journal.id}-${sha256Hex(path).slice(0, 16)}.tmp`);
  }

  private clearJournal(): void {
    unlinkIfPresent(this.journalPath);
    fsyncDirectory(this.directory);
  }

  private readJournal(): Journal | undefined {
    if (!tryLstat(this.journalPath)) return undefined;
    const journal = JSON.parse(readFileSync(this.journalPath, "utf8")) as Journal;
    if (journal.version !== 1 || !/^[\da-f-]{36}$/u.test(journal.id) ||
      !["applying", "committed"].includes(journal.status) || journal.attempted < 0 ||
      journal.attempted > journal.operations.length) {
      throw new Error("Invalid workspace transaction journal");
    }
    return journal;
  }

  private rollBack(journal: Journal): void {
    const conflicts: string[] = [];
    for (let index = journal.attempted - 1; index >= 0; index -= 1) {
      const operation = journal.operations[index]!;
      try {
        const { absolutePath } = resolveWorkspaceMutationPath(this.root, operation.path);
        unlinkIfPresent(this.stagedPath(journal, absolutePath));
        const current = readWorkspaceImage(this.root, operation.path);
        if (matches(current, operation.before)) continue;
        if (!matches(current, operation.after)) {
          conflicts.push(operation.path);
          continue;
        }
        this.writeOperation(journal, operation.path, current, operation.before);
      } catch {
        conflicts.push(operation.path);
      }
    }
    if (conflicts.length) throw new WorkspaceTransactionConflict(conflicts);
    for (const directory of [...journal.newDirectories].reverse()) {
      const { absolutePath } = resolveWorkspaceMutationPath(this.root, directory);
      try {
        rmdirSync(absolutePath);
      } catch (error) {
        if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      }
    }
    this.clearJournal();
  }
}
