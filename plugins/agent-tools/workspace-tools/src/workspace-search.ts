import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { literalMatches, type LiteralFile } from "./literal-search.js";
import ignore, { type Ignore } from "ignore";
import { sanitizeEnvironment } from "./child-process.js";
import { IGNORED_SEARCH_DIRS } from "./file-policy.js";
import { isSensitiveWorkspacePath, resolveSandboxedWorkspacePath } from "./sandbox-path.js";
import type { SearchMatcherRequest, SearchMatchLine } from "./search-matcher-worker.js";

export interface WorkspaceSearchInput {
  path?: string;
  filePattern?: string;
  contentQuery?: string;
  maxResults?: number;
  isRegex?: boolean;
  caseSensitive?: boolean;
  contextLines?: number;
}

type FileMatch = { path: string } & Partial<SearchMatchLine>;
const maxCandidates = 20_000;
const maxScannedBytes = 64 * 1024 * 1024;
const maxIgnoreBytes = 256 * 1024;
const searchTimeoutMs = 10_000;

function comparePaths(left: string, right: string) {
  return Buffer.compare(Buffer.from(left),Buffer.from(right));
}

function createIgnoreRules(root: string, signal: AbortSignal) {
  const cache = new Map<string, Promise<Ignore | undefined>>();
  function inDirectory(directory: string) {
    let pending = cache.get(directory);
    if (pending) return pending;
    pending = (async () => {
      signal.throwIfAborted();
      const path = join(root, directory, ".gitignore");
      const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
        return undefined;
      });
      if (!info?.isFile()) return undefined;
      if (info.size > maxIgnoreBytes) throw new Error("Workspace .gitignore file exceeds the search budget");
      return ignore({ ignorecase: false }).add(await readFile(path, { encoding: "utf8", signal }));
    })();
    cache.set(directory, pending);
    return pending;
  }
  return async (path: string, directory: boolean) => {
    const segments = path.split("/");
    const stack: Array<{ depth: number; rules: Ignore }> = [];
    for (let index = 0; index < segments.length; index++) {
      const part = segments[index]!;
      if (IGNORED_SEARCH_DIRS.has(part) || isSensitiveWorkspacePath(segments.slice(0, index + 1).join("/"), root)) return true;
      const rules = await inDirectory(segments.slice(0, index).join("/"));
      if (rules) stack.push({ depth: index, rules });
      const suffix = index < segments.length - 1 || directory ? "/" : "";
      let ignored = false;
      for (const { depth, rules: ancestor } of stack) {
        const result = ancestor.test(segments.slice(depth, index + 1).join("/") + suffix);
        if (result.ignored || result.unignored) ignored = result.ignored;
      }
      if (ignored) return true;
    }
    return false;
  };
}

async function* walk(root: string, directory: string, signal: AbortSignal, isIgnored: ReturnType<typeof createIgnoreRules>): AsyncGenerator<string> {
  signal.throwIfAborted();
  const entries = await readdir(join(root, directory), { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    return [];
  });
  entries.sort((left, right) => comparePaths(left.name, right.name));
  for (const entry of entries) {
    signal.throwIfAborted();
    const path = directory === "." ? entry.name : directory + "/" + entry.name;
    if (await isIgnored(path, entry.isDirectory())) continue;
    if (entry.isDirectory()) yield* walk(root, path, signal, isIgnored);
    if (entry.isFile()) yield path;
  }
}

export function listVisibleFiles(root:string, signal:AbortSignal) {
  return walk(root, ".", signal, createIgnoreRules(root, signal));
}

async function* listWithRipgrep(root: string, directory: string, signal: AbortSignal): AsyncGenerator<string> {
  signal.throwIfAborted();
  // The shared ignore and regex handling below keeps both enumerators compatible.
  const child = spawn("rg", [
    "--files", "--null", "--sort", "path", "--path-separator", "/", "--no-config", "--no-follow", "--no-ignore", "--hidden",
    ...[...IGNORED_SEARCH_DIRS].flatMap(name => ["--glob", "!" + name]),
    "--", directory
  ], { cwd: root, env: sanitizeEnvironment(process.env), stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  const closed = new Promise<number | null>(resolve => child.once("close", resolve));
  const stop = () => { child.kill(); };
  signal.addEventListener("abort", stop, { once: true });
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    if (signal.aborted) stop();
    let pending = "";
    child.stdout.setEncoding("utf8");
    for await (const chunk of child.stdout) {
      signal.throwIfAborted();
      const parts = (pending + chunk).split("\0");
      pending = parts.pop()!;
      for (const path of parts) yield path.replace(/^\.\//u, "");
    }
    const code = await closed;
    signal.throwIfAborted();
    if (code !== 0 && code !== 1) throw new Error("ripgrep could not enumerate workspace files");
  } finally {
    signal.removeEventListener("abort", stop);
    stop();
    await closed;
  }
}

async function* candidates(
  root: string, directory: string, signal: AbortSignal,
  isIgnored: ReturnType<typeof createIgnoreRules>, preferRipgrep: boolean
) {
  if (preferRipgrep) {
    try {
      for await (const path of listWithRipgrep(root, directory, signal)) {
        if (!(await isIgnored(path, false))) yield path;
      }
      return;
    } catch (error) {
      signal.throwIfAborted();
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  if (directory === "." || !(await isIgnored(directory, true))) yield* walk(root, directory, signal, isIgnored);
}

function createMatcher(filePattern: RegExp | undefined, contentPattern: RegExp | undefined, contextLines: number, signal: AbortSignal) {
  const extension = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
  const worker = new Worker(new URL("./search-matcher-worker" + extension, import.meta.url), {
    execArgv: [], workerData: { filePattern, contentPattern, contextLines }
  });
  let failure: Error | undefined;
  worker.on("error", error => { failure = error; });
  worker.on("exit", code => { failure ??= new Error("Workspace search matcher exited with code " + code); });
  function request<T>(value: SearchMatcherRequest): Promise<T> {
    signal.throwIfAborted();
    if (failure) throw failure;
    return new Promise<T>((resolve, reject) => {
      const onExit = () => settle(() => reject(failure ?? new Error("Workspace search matcher exited")));
      const onAbort = () => settle(() => reject(signal.reason));
      const onMessage = (result: T) => settle(() => resolve(result));
      function settle(finish: () => void) {
        worker.off("exit", onExit);
        worker.off("message", onMessage);
        signal.removeEventListener("abort", onAbort);
        finish();
      }
      worker.once("exit", onExit);
      worker.once("message", onMessage);
      signal.addEventListener("abort", onAbort, { once: true });
      worker.postMessage(value);
    });
  }
  return {
    matchName: (path: string) => request<boolean>({ path }),
    matchContent: (bytes: Buffer, limit: number) => request<SearchMatchLine[]>({ bytes, limit }),
    stop: () => worker.terminate()
  };
}

function missingPath(error: NodeJS.ErrnoException) {
  if (error.code === "ENOENT" || error.code === "ENOTDIR" || error.code === "ELOOP") return undefined;
  throw error;
}

export async function readSearchFile(root: string, path: string, maxFileBytes: number, remaining: number, signal: AbortSignal) {
  const first = await lstat(path).catch(missingPath);
  if (!first?.isFile()) return undefined;
  const flags = constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const handle = await open(path, flags).catch(missingPath);
  if (!handle) return undefined;
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || first.dev !== opened.dev || first.ino !== opened.ino || opened.size > maxFileBytes) return undefined;
    if (opened.size > remaining) return null;
    const authorize = async () => {
      if (await realpath(root) !== root || resolveSandboxedWorkspacePath(root, path).absolutePath !== path) {
        throw new Error("Workspace search path changed during enumeration");
      }
      const current = await lstat(path).catch(missingPath);
      return current?.dev === opened.dev && current?.ino === opened.ino;
    };
    if (!(await authorize())) return undefined;
    const bytes = Buffer.alloc(opened.size);
    let received = 0;
    while (received < bytes.length) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, received, bytes.length - received, received);
      if (!bytesRead) break;
      received += bytesRead;
    }
    if (!(await authorize())) return undefined;
    return bytes.subarray(0, received);
  } finally {
    await handle.close();
  }
}

export async function searchWorkspaceFiles(
  root: string, input: WorkspaceSearchInput, maxFileBytes: number, signal: AbortSignal, preferRipgrep = true
): Promise<{ matches: FileMatch[]; truncated: boolean }> {
  signal.throwIfAborted();
  if (await realpath(root) !== root) throw new Error("Workspace search root changed");
  const start = resolveSandboxedWorkspacePath(root, input.path ?? ".", true);
  const info = await stat(start.absolutePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    return undefined;
  });
  const nameFilter = input.filePattern ? new RegExp(input.filePattern, "iu") : undefined;
  const flags = input.caseSensitive === false ? "iu" : "u";
  const query = input.contentQuery;
  const literal = query && input.isRegex === false ? query.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&") : query;
  const contentFilter = literal ? new RegExp(literal, flags) : undefined;
  const maxResults = input.maxResults ?? 50;
  const contextLines = input.contextLines ?? 0;
  const matches: FileMatch[] = [];
  let scannedFiles = 0;
  let scannedBytes = 0;
  if (!info?.isDirectory() && !info?.isFile()) return { matches, truncated: false };

  const deadline = AbortSignal.timeout(searchTimeoutMs);
  const bounded = AbortSignal.any([signal, deadline]);
  const matcher = nameFilter || contentFilter ? createMatcher(nameFilter, contentFilter, contextLines, bounded) : undefined;
  const ignored = createIgnoreRules(root, bounded);
  if (info.isFile() && (info.size > maxFileBytes || await ignored(start.relativePosixPath, false))) {
    await matcher?.stop();
    return { matches, truncated: false };
  }
  const files = info.isDirectory() ? candidates(root, start.relativePosixPath, bounded, ignored, preferRipgrep) : [start.relativePosixPath];
  let accelerated = preferRipgrep && input.isRegex === false && input.caseSensitive !== false && !!query &&
    query.length < 2048 && !/[\r\n\0]/u.test(query) && Buffer.from(query).toString("utf8") === query;
  const batch: LiteralFile[] = [];
  let batchBytes = 0;
  async function flush() {
    if (!batch.length) return;
    const ready = batch.splice(0);
    batchBytes = 0;
    if (accelerated) {
      try { matches.push(...await literalMatches(ready, query!, maxResults - matches.length, contextLines, bounded)); return; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; accelerated = false; }
    }
    for (const {path,bytes} of ready) {
      if (matches.length >= maxResults) break;
      const found = await matcher!.matchContent(bytes, maxResults - matches.length);
      matches.push(...found.map(match => ({ path, ...match })));
    }
  }
  try {
    for await (const path of files) {
      bounded.throwIfAborted();
      if (++scannedFiles > maxCandidates) { await flush(); return { matches, truncated: true }; }
      // As before, a path naming a single file does not apply a filename filter.
      if (info.isDirectory() && nameFilter && !(await matcher!.matchName(path))) continue;
      const resolved = resolveSandboxedWorkspacePath(root, path);
      if (!contentFilter) {
        matches.push({ path: resolved.relativePosixPath });
      } else {
        const bytes = await readSearchFile(root, resolved.absolutePath, maxFileBytes, maxScannedBytes - scannedBytes, bounded);
        if (bytes === null) { await flush(); return { matches, truncated: true }; }
        if (!bytes) continue;
        scannedBytes += bytes.length;
        bounded.throwIfAborted();
        if (bytes.includes(0)) continue;
        batch.push({path:resolved.relativePosixPath,bytes});
        batchBytes += bytes.length;
        if (!accelerated || batch.length >= 64 || batchBytes >= 1024 * 1024) await flush();
      }
      if (matches.length >= maxResults) return { matches, truncated: true };
    }
    await flush();
    if (matches.length >= maxResults) return { matches, truncated: true };
  } catch (error) {
    signal.throwIfAborted();
    if (!deadline.aborted) throw error;
    return { matches, truncated: true };
  } finally {
    await matcher?.stop();
  }
  return { matches, truncated: false };
}
