import { execFile } from "node:child_process";
import { constants, type Stats } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type { AgentWorkspaceIsolation, AgentToolScope } from "@kernelbrand/protocol";
import { sanitizeEnvironment } from "./child-process.js";
import type { WorkspaceChangeSets } from "./change-set-tools.js";
import { IGNORED_SEARCH_DIRS, sha256Hex } from "./file-policy.js";
import { isSensitiveWorkspacePath, resolveSandboxedWorkspacePath } from "./sandbox-path.js";
import { readWorkspaceImage, type WorkspaceChange } from "./workspace-change-plan.js";

const run = promisify(execFile);
const MAX_FILES = 25_000;
const MAX_BYTES = 256 * 1024 * 1024;

async function git(cwd: string, args: string[], signal?: AbortSignal) {
  const env = sanitizeEnvironment(process.env);
  for (const key of Object.keys(env)) if (key.toUpperCase().startsWith("GIT_")) delete env[key];
  return (await run("git", ["-c", "core.hooksPath=" + (process.platform === "win32" ? "NUL" : "/dev/null"), ...args],
    { cwd, signal, timeout: 30_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024, env })).stdout;
}

function excluded(root: string, path: string): boolean {
  return isSensitiveWorkspacePath(path, root) || path.split("/").some(part => IGNORED_SEARCH_DIRS.has(part.toLowerCase()));
}

async function* walk(root: string, prefix = "", visited = { count: 0 }): AsyncGenerator<string> {
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
    if (++visited.count > MAX_FILES) throw new Error("SUBAGENT_WORKSPACE_FILE_LIMIT");
    const path = prefix ? prefix + "/" + entry.name : entry.name;
    if (excluded(root, path)) continue;
    if (entry.isDirectory()) yield* walk(root, path, visited);
    else if (entry.isFile()) yield path;
  }
}

async function readStableFile(path: string, expected: Stats, signal: AbortSignal): Promise<Buffer> {
  const fd = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const current = await fd.stat();
    if (current.dev !== expected.dev || current.ino !== expected.ino || current.size !== expected.size || current.nlink !== 1) {
      throw new Error("SUBAGENT_WORKSPACE_CHANGED_DURING_COPY");
    }
    const bytes = Buffer.alloc(expected.size);
    let offset = 0;
    while (offset < bytes.length) {
      signal.throwIfAborted();
      const { bytesRead } = await fd.read(bytes, offset, Math.min(1024 * 1024, bytes.length - offset), offset);
      if (bytesRead === 0) throw new Error("SUBAGENT_WORKSPACE_CHANGED_DURING_COPY");
      offset += bytesRead;
    }
    const after = await fd.stat();
    if (after.size !== expected.size || after.mtimeMs !== expected.mtimeMs || (await realpath(path)) !== path) {
      throw new Error("SUBAGENT_WORKSPACE_CHANGED_DURING_COPY");
    }
    return bytes;
  } finally { await fd.close(); }
}

async function snapshot(root: string, paths: Iterable<string> | AsyncIterable<string>, signal: AbortSignal, copyTo?: string) {
  const files = new Map<string, string>();
  let size = 0;
  let visited = 0;
  for await (const path of paths) {
    signal.throwIfAborted();
    if (++visited > MAX_FILES) throw new Error("SUBAGENT_WORKSPACE_FILE_LIMIT");
    if (!path || excluded(root, path) || files.has(path)) continue;
    const candidate = resolve(root, path);
    try {
      const stats = await lstat(candidate);
      if (!stats.isFile() || stats.nlink !== 1) continue;
      const { absolutePath } = resolveSandboxedWorkspacePath(root, path);
      if (absolutePath !== candidate || await realpath(candidate) !== candidate) continue;
      if (size + stats.size > MAX_BYTES) throw new Error("SUBAGENT_WORKSPACE_SIZE_LIMIT");
      const bytes = await readStableFile(candidate, stats, signal);
      size += bytes.length;
      if (size > MAX_BYTES) throw new Error("SUBAGENT_WORKSPACE_SIZE_LIMIT");
      files.set(path, sha256Hex(bytes));
      if (copyTo) {
        const dest = join(copyTo, path);
        await mkdir(dirname(dest), { recursive: true });
        await writeFile(dest, bytes, { mode: stats.mode & 0o777 });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return files;
}

/** Copy the working bytes, including uncommitted edits, without checking out Git filters or hooks. */
export async function prepareSubagentWorkspace(parentRoot: string, parentScope: AgentToolScope,
  changes: WorkspaceChangeSets, signal: AbortSignal): Promise<AgentWorkspaceIsolation & { root: string }> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "kernelbrand-subagent-")));
  const worktree = join(directory, basename(directory));
  let gitRoot: string | undefined;
  let cleanup: Promise<void> | undefined;
  const dispose = (): Promise<void> => cleanup ??= (async () => {
    if (gitRoot) {
      try { await git(gitRoot, ["worktree", "remove", "--force", worktree]); } catch (error) {
        await rm(directory, { recursive: true, force: true, maxRetries: 3 });
        const registry = await git(gitRoot, ["worktree", "list", "--porcelain", "-z"]);
        if (registry.split("\0").some(entry => entry === "worktree " + worktree.replaceAll("\\", "/"))) throw error;
        return;
      }
    }
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  })();
  try {
    const repository = await git(parentRoot, ["rev-parse", "--show-toplevel"], signal).catch(() => undefined);
    const head = repository && await git(parentRoot, ["rev-parse", "--verify", "HEAD"], signal).catch(() => undefined);
    signal.throwIfAborted();
    let root = worktree;
    let paths: Iterable<string> | AsyncIterable<string> = walk(parentRoot);
    if (repository && head) {
      gitRoot = await realpath(repository.trim());
      await git(gitRoot, ["worktree", "add", "--detach", "--no-checkout", "--", worktree, head.trim()], signal);
      await git(worktree, ["read-tree", "HEAD"], signal);
      root = join(worktree, relative(gitRoot, parentRoot));
      paths = (await git(parentRoot, ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "."], signal)).split("\0");
    }
    await mkdir(root, { recursive: true });
    const baseline = await snapshot(parentRoot, paths, signal, root);
    return {
      root,
      async preview() {
        const final = await snapshot(root, walk(root), signal);
        const edits: WorkspaceChange[] = [];
        const hashes = new Map<string, string | null>();
        for (const path of new Set([...baseline.keys(), ...final.keys()])) {
          const before = baseline.get(path);
          const after = final.get(path);
          if (before === after) continue;
          hashes.set(path, before ?? null);
          if (after === undefined) edits.push({ kind: "delete", path });
          else {
            const image = readWorkspaceImage(root, path);
            if (image?.sha256 !== after) throw new Error("SUBAGENT_WORKSPACE_CHANGED_DURING_PREVIEW");
            edits.push({ kind: before === undefined ? "create" : "modify", path, content: image.content });
          }
        }
        return edits.length ? changes.preview(parentScope, edits, hashes) : undefined;
      },
      dispose
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}
