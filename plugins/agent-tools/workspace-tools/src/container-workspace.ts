import { mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { IGNORED_SEARCH_DIRS, sha256Hex } from "./file-policy.js";
import { isSensitiveWorkspacePath } from "./sandbox-path.js";
import { resolveWorkspaceMutationPath, tryLstat, type WorkspaceChange } from "./workspace-change-plan.js";

const MAX_COPY_BYTES = 64 * 1024 * 1024;
const MAX_COPY_ENTRIES = 6_000;
const MAX_DEPTH = 32;

interface SnapshotEntry {
  sha256: string;
  mode: number;
}

function collectFiles(source: string, destination?: string): Map<string, SnapshotEntry> {
  const files = new Map<string, SnapshotEntry>();
  let bytes = 0;
  let entries = 0;
  function walk(directory: string, depth: number) {
    if (depth > MAX_DEPTH) throw new Error("Isolated workspace exceeds directory depth limit");
    for (const entry of readdirSync(join(source, directory))) {
      entries += 1;
      if (entries > MAX_COPY_ENTRIES) throw new Error("Isolated workspace has too many files");
      const path = directory ? directory + "/" + entry : entry;
      if (IGNORED_SEARCH_DIRS.has(entry) || isSensitiveWorkspacePath(path, source)) continue;
      const rawPath = join(source, path);
      const stats = tryLstat(rawPath);
      if (!stats || stats.isSymbolicLink() || stats.nlink > 1 && !stats.isDirectory()) {
        if (!destination) throw new Error(`Container produced a linked file: ${path}`);
        continue;
      }
      const { absolutePath } = resolveWorkspaceMutationPath(source, path);
      if (stats.isDirectory()) {
        if (destination) mkdirSync(join(destination, path), { recursive: true });
        walk(path, depth + 1);
        continue;
      }
      if (!stats.isFile()) throw new Error(`Unsupported file in isolated workspace: ${path}`);
      if (bytes + stats.size > MAX_COPY_BYTES) throw new Error("Isolated workspace exceeds copy size limit");
      const content = readFileSync(absolutePath);
      bytes += content.length;
      if (bytes > MAX_COPY_BYTES) throw new Error("Isolated workspace exceeds copy size limit");
      const mode = stats.mode & 0o777;
      files.set(path, { sha256: sha256Hex(content), mode });
      if (destination) {
        const output = join(destination, path);
        mkdirSync(dirname(output), { recursive: true });
        writeFileSync(output, content, { flag: "wx", mode });
      }
    }
  }
  walk("", 0);
  return files;
}

export class IsolatedWorkspaceCopy {
  private readonly temporaryRoot = realpathSync(tmpdir());
  readonly directory = mkdtempSync(join(this.temporaryRoot, "kernelbrand-container-copy-"));
  readonly seed = join(this.directory, "seed");
  readonly output = join(this.directory, "output");
  private readonly original: Map<string, SnapshotEntry>;

  constructor(source: string) {
    try {
      mkdirSync(this.seed);
      this.original = collectFiles(source, this.seed);
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  changes(): { changes: WorkspaceChange[]; expected: Map<string, string | null> } {
    const actual = collectFiles(this.output);
    const changes: WorkspaceChange[] = [];
    const expected = new Map<string, string | null>();
    const decode = (path: string) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
      .decode(readFileSync(resolveWorkspaceMutationPath(this.output, path).absolutePath));
    const deleted = new Map([...this.original].filter(([path]) => !actual.has(path)));
    for (const [path, current] of actual) {
      const prior = this.original.get(path);
      if (prior?.sha256 === current.sha256) continue;
      expected.set(path, prior?.sha256 ?? null);
      if (prior) {
        changes.push({ kind: "modify", path, content: decode(path) });
        continue;
      }
      const moved = [...deleted].filter(([, prior]) => prior.sha256 === current.sha256);
      if (moved.length === 1) {
        const [previousPath, previous] = moved[0]!;
        changes.push({ kind: "rename", path: previousPath, to: path });
        deleted.delete(previousPath);
        expected.set(previousPath, previous.sha256);
      } else {
        changes.push({ kind: "create", path, content: decode(path) });
      }
    }
    for (const [path, prior] of deleted) {
      changes.push({ kind: "delete", path });
      expected.set(path, prior.sha256);
    }
    return { changes, expected };
  }

  dispose(): void {
    const target = resolve(this.directory);
    if (dirname(target) !== this.temporaryRoot || !basename(target).startsWith("kernelbrand-container-copy-")) {
      throw new Error("Invalid isolated workspace cleanup path");
    }
    rmSync(target, { recursive: true, force: true, maxRetries: 4 });
  }
}
