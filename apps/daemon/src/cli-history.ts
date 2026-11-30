import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CoordinatorStorageMutator } from "@kernelbrand/storage";
import { createSessionSearchPort } from "./harness-storage-ports.js";
import { createSessionGraphStorage } from "./runtime-storage-ports.js";

const channelId = "channel.headless";
const principalId = "owner:local";
const principalTrust = "owner_verified" as const;
const formatKey = "standalone_cli_history";

function containedBy(directory: string, path: string) {
  const rel = relative(directory, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}

function physicalPath(path: string): string {
  const suffix: string[] = [];
  let base = path;
  while (!existsSync(base)) {
    const parent = dirname(base);
    if (parent === base) throw new Error("CLI history directory is unavailable");
    suffix.unshift(basename(base));
    base = parent;
  }
  return resolve(realpathSync(base), ...suffix);
}

export function validateCliHistoryPath(path: string, workspace: string) {
  const lexicalRoot = resolve(workspace);
  const physicalRoot = realpathSync(lexicalRoot);
  const absolute = resolve(path);
  const canonical = physicalPath(absolute);
  if (containedBy(lexicalRoot, absolute) || containedBy(physicalRoot, canonical)) {
    throw new Error("CLI history database must live outside the workspace");
  }
  if (existsSync(canonical) && !statSync(canonical).isFile()) throw new Error("CLI history database must be a file");
  return { path: canonical, physicalRoot };
}

export function openCliHistory({ path, physicalRoot }: ReturnType<typeof validateCliHistoryPath>, sessionName: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (physicalPath(path) !== path) throw new Error("CLI history path changed");
  // SessionGraph keeps its writable head in memory. A separate SQLite lock
  // releases on process exit while the dialogue DB can commit each turn.
  const lockPath = path + ".lock";
  for (const sidecar of [lockPath, path + "-wal", path + "-shm", path + "-journal"]) {
    if (physicalPath(sidecar) !== sidecar) throw new Error("CLI history sidecar resolves to another location");
  }
  closeSync(openSync(lockPath, "a", 0o600));
  const lock = new DatabaseSync(lockPath);
  let db: CoordinatorStorageMutator;
  try {
    lock.exec("BEGIN EXCLUSIVE");
    if (existsSync(path) && statSync(path).size > 0) assertCliHistoryFormat(path);
    closeSync(openSync(path, "a", 0o600));
    db = new CoordinatorStorageMutator(path);
    try {
      db.sqlite.prepare("INSERT OR IGNORE INTO kernel_runtime_meta(meta_key,meta_value) VALUES(?,'1')").run(formatKey);
    } catch (error) {
      db.close();
      throw error;
    }
  } catch (error) {
    lock.close();
    if ((error as { errcode?: number }).errcode === 5) throw new Error("CLI history database is already in use", { cause: error });
    throw error;
  }
  const getStorage = () => db;
  const namespace = createHash("sha256").update(physicalRoot).digest("hex");
  const sessionId = "session:cli:" + namespace + ":" + sessionName;
  const session = { channelId, sessionId, principalId, principalTrust, audienceScope: "only_owner" as const };
  return {
    options: {
      sessionStorage: createSessionGraphStorage(getStorage),
      sessionSearch: createSessionSearchPort(getStorage),
      toolScopeIdentity: () => ({ instanceId: "cli:" + namespace, target: "local" as const })
    },
    admission(stateRev: number) {
      const eventId = "evt_cli_" + randomUUID();
      const now = Date.now();
      db.appendEvent({
        event_id: eventId,
        wall_ts_ms: now,
        virtual_ts_ms: now,
        source_channel_id: channelId,
        principal_id: principalId,
        principal_trust: principalTrust,
        venue_type: "private_1on1",
        audience_scope: "only_owner",
        event_category: "perception_committed",
        modality: "text",
        summary_text: "",
        payload_json: "{}",
        state_rev_after: stateRev,
        active_modules_mask: 31
      });
      return { ...session, eventId };
    },
    close() {
      try { db.close(); } finally { lock.close(); }
    }
  };
}

function assertCliHistoryFormat(path: string) {
  const probe = new DatabaseSync(path, { readOnly: true });
  try {
    const format = probe.prepare("SELECT meta_value FROM kernel_runtime_meta WHERE meta_key=?").get(formatKey);
    if (format?.meta_value !== "1") throw new Error("Unrecognized format");
  } catch (error) {
    throw new Error("Existing database is not an kernelbrand CLI history archive", { cause: error });
  } finally {
    probe.close();
  }
}
