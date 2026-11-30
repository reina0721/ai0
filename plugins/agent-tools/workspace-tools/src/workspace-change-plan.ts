import type { WorkspaceFileDiff } from "@kernelbrand/protocol";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { createTwoFilesPatch } from "diff";
import { z } from "zod";
import { sha256Hex } from "./file-policy.js";
import { resolveSandboxedWorkspacePath, WorkspaceSandboxError } from "./sandbox-path.js";

const MAX_FILE_BYTES = 1_048_576;
const MAX_CHANGE_BYTES = 4 * MAX_FILE_BYTES;
const MAX_CHANGES = 64;
const windowsReserved = /^(?:con|aux|nul|prn|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu;
const path = z.string().min(1).max(1024);
const content = z.string().max(MAX_FILE_BYTES);
const edit = z.object({ target: z.string().min(1).max(MAX_FILE_BYTES), replacement: content }).strict();

export const WorkspaceChangesSchema = z.array(z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("create"), path, content }).strict(),
  z.object({
    kind: z.literal("modify"), path, content: content.optional(), edits: z.array(edit).min(1).max(30).optional()
  }).strict(),
  z.object({ kind: z.literal("delete"), path }).strict(),
  z.object({ kind: z.literal("rename"), path, to: path, content: content.optional() }).strict()
])).min(1).max(MAX_CHANGES);

export type WorkspaceChange = z.infer<typeof WorkspaceChangesSchema>[number];
export type WorkspaceTextEdit = z.infer<typeof edit>;

export interface FileImage {
  content: string;
  sha256: string;
  mode: number;
}

export interface FileOperation {
  path: string;
  before: FileImage | null;
  after: FileImage | null;
}

export interface WorkspaceChangePlan {
  operations: FileOperation[];
  files: WorkspaceFileDiff[];
}

export function tryLstat(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function resolveWorkspaceMutationPath(workspaceRoot: string, requested: string) {
  const path = requested.replaceAll("\\", "/");
  const parts = path.split("/");
  if (path !== path.trim() || parts.some(part => !part || part === "." || part === ".." ||
    /[<>:"|?*\u0000-\u001F]/u.test(part) || /[ .]$/u.test(part) || windowsReserved.test(part))) {
    throw new WorkspaceSandboxError("INVALID_PATH", `Expected a workspace-relative path: ${requested}`);
  }
  let cursor = workspaceRoot;
  if (realpathSync(cursor) !== cursor || !tryLstat(cursor)?.isDirectory()) {
    throw new Error("Workspace root changed");
  }
  for (const [index, part] of parts.entries()) {
    cursor = resolve(cursor, part);
    const entry = tryLstat(cursor);
    if (entry?.isSymbolicLink() || (entry && index < parts.length - 1 && !entry.isDirectory())) {
      throw new WorkspaceSandboxError("INVALID_PATH", `Invalid or linked path component: ${requested}`);
    }
  }
  return resolveSandboxedWorkspacePath(workspaceRoot, path);
}

export function readWorkspaceImage(workspaceRoot: string, path: string): FileImage | null {
  const { absolutePath } = resolveWorkspaceMutationPath(workspaceRoot, path);
  const stats = tryLstat(absolutePath);
  if (!stats) return null;
  if (!stats.isFile() || stats.nlink > 1 || stats.size > MAX_FILE_BYTES) {
    throw new Error(`Workspace edit requires a regular UTF-8 file up to ${MAX_FILE_BYTES} bytes: ${path}`);
  }
  const bytes = readFileSync(absolutePath);
  const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  return fileImage(content, stats.mode & 0o777);
}

function fileImage(content: string, mode: number): FileImage {
  const bytes = Buffer.from(content, "utf8");
  if (bytes.length > MAX_FILE_BYTES || bytes.includes(0) || bytes.toString("utf8") !== content) {
    throw new Error(`Workspace edit requires UTF-8 text up to ${MAX_FILE_BYTES} bytes without NUL characters`);
  }
  return { content, sha256: sha256Hex(bytes), mode };
}

export function applyWorkspaceTextEdits(content: string, edits: readonly WorkspaceTextEdit[], path: string): string {
  let working = content;
  for (const [index, { target, replacement }] of edits.entries()) {
    const position = working.indexOf(target);
    const label = `Hunk #${index + 1} in ${path}`;
    if (position === -1) throw new Error(`${label} target not found`);
    if (working.indexOf(target, position + 1) !== -1) throw new Error(`${label} target is ambiguous`);
    working = working.slice(0, position) + replacement + working.slice(position + target.length);
  }
  return working;
}

export function buildWorkspaceChangePlan(
  workspaceRoot: string, changes: WorkspaceChange[], expected?: ReadonlyMap<string, string | null>, includeDiff = true
): WorkspaceChangePlan {
  const occupied = new Set<string>();
  const operations: FileOperation[] = [];
  const files: WorkspaceFileDiff[] = [];
  let bytes = 0;
  const reserve = (requested: string) => {
    const { relativePosixPath: path } = resolveWorkspaceMutationPath(workspaceRoot, requested);
    const key = process.platform === "linux" ? path : path.toLowerCase();
    if ([...occupied].some(other => key === other || key.startsWith(other + "/") || other.startsWith(key + "/"))) {
      throw new Error(`Multiple changes target the same or a parent path: ${path}`);
    }
    occupied.add(key);
    const before = readWorkspaceImage(workspaceRoot, path);
    if (expected && (!expected.has(path) || expected.get(path) !== (before?.sha256 ?? null))) {
      throw new Error(`Workspace changed since the isolated copy was created: ${path}`);
    }
    return { path, before };
  };
  for (const change of WorkspaceChangesSchema.parse(changes)) {
    const source = reserve(change.path);
    if ((change.kind === "create") === Boolean(source.before)) {
      throw new Error(source.before ? `File already exists: ${source.path}` : `File not found: ${source.path}`);
    }
    const before = source.before;
    let updated: string | undefined;
    let to: string | undefined;
    switch (change.kind) {
      case "create":
        updated = change.content;
        break;
      case "modify":
        if ((change.content === undefined) === (change.edits === undefined)) {
          throw new Error(`Provide exactly one of content or edits: ${source.path}`);
        }
        updated = change.content ?? applyWorkspaceTextEdits(before!.content, change.edits!, source.path);
        break;
      case "delete":
        break;
      case "rename": {
        const destination = reserve(change.to);
        if (destination.before) throw new Error(`Rename destination exists: ${destination.path}`);
        to = destination.path;
        updated = change.content ?? before!.content;
        break;
      }
    }
    const after = updated === undefined ? null : fileImage(updated, before?.mode ?? 0o644);
    bytes += Buffer.byteLength(before?.content ?? "") + Buffer.byteLength(updated ?? "");
    if (bytes > MAX_CHANGE_BYTES) throw new Error(`Workspace change set exceeds ${MAX_CHANGE_BYTES} bytes`);
    if (to) operations.push({ path: to, before: null, after });
    operations.push({ ...source, after: to ? null : after });
    if (includeDiff) {
      const diff = createTwoFilesPatch(
        before ? "a/" + source.path : "/dev/null",
        after ? "b/" + (to ?? source.path) : "/dev/null",
        before?.content ?? "", after?.content ?? "", undefined, undefined,
        { context: 3, timeout: 200 }
      );
      if (diff === undefined) throw new Error("Diff exceeded computation budget. Preview a smaller change set.");
      files.push({ kind: change.kind, path: source.path, to, beforeSha256: before?.sha256, afterSha256: after?.sha256, diff });
    }
  }
  return { operations, files };
}
