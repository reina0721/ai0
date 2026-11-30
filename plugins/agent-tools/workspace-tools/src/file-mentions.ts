import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { diffArrays } from "diff";
import type {
  AgentPromptInput,
  WorkspaceEvidencePort,
  WorkspaceTurnBaseline,
  TurnDeliverablesSummary
} from "@kernelbrand/protocol";
import { sha256Hex } from "./file-policy.js";
import { resolveSandboxedWorkspacePath } from "./sandbox-path.js";
import { listVisibleFiles, readSearchFile } from "./workspace-search.js";

const maxSnapshotBytes = 16 * 1024 * 1024;
const maxTextBytes = 1024 * 1024;
const maxFileCount = 4096;
const maxLines = 131072;

function textLines(bytes: Buffer): string[] | undefined {
  if (bytes.includes(0)) return;
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return text.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
  } catch {
    return;
  }
}

export function workspaceEvidence(root: string): WorkspaceEvidencePort {
  const rootId = sha256Hex(root);
  const physicalRootDigest = () => {
    const canonical = realpathSync(root);
    const stats = lstatSync(root, { bigint: true });
    if (!stats.isDirectory() || canonical !== root) throw new Error("Workspace root is unavailable");
    return sha256Hex(JSON.stringify([canonical, String(stats.dev), String(stats.ino)]));
  };
  const rootDigest = physicalRootDigest();

  function verifyMention({ path, sha256 }: { path: string; sha256: string }): boolean {
    const target = resolveSandboxedWorkspacePath(root, path);
    if (target.relativePosixPath !== path) return false;
    const fd = openSync(target.absolutePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const before = fstatSync(fd);
      if (!before.isFile() || before.size > maxTextBytes || realpathSync(target.absolutePath) !== target.absolutePath) return false;
      const buffer = Buffer.alloc(before.size);
      for (let offset = 0; offset < buffer.length;) {
        const read = readSync(fd, buffer, offset, buffer.length - offset, offset);
        if (!read) return false;
        offset += read;
      }
      const after = fstatSync(fd);
      const current = lstatSync(target.absolutePath);
      return after.mtimeMs === before.mtimeMs && after.size === before.size && current.isFile() &&
        current.ino === before.ino && current.dev === before.dev && sha256Hex(buffer) === sha256;
    } finally { closeSync(fd); }
  }
  async function authorized(path: string, limit: number, signal: AbortSignal) {
    const target = resolveSandboxedWorkspacePath(root, path);
    const bytes = await readSearchFile(root, target.absolutePath, limit, limit, signal);
    if (!bytes)
      throw new Error("Workspace file unavailable or exceeds the read limit: " + target.relativePosixPath);
    return { path: target.relativePosixPath, bytes };
  }
  async function snapshot(signal: AbortSignal): Promise<WorkspaceTurnBaseline> {
    const files: WorkspaceTurnBaseline["files"] = [];
    let partial = false,
      remaining = maxSnapshotBytes,
      lineBudget = maxLines;
    for await (const path of listVisibleFiles(root, signal)) {
      if (files.length >= maxFileCount || remaining <= 0) {
        partial = true;
        break;
      }
      const target = resolveSandboxedWorkspacePath(root, path);
      const bytes = await readSearchFile(root, target.absolutePath, maxTextBytes, remaining, signal);
      if (!bytes) {
        partial = true;
        continue;
      }
      remaining -= bytes.length;
      const text = textLines(bytes);
      const lines =
        text && text.length <= lineBudget
          ? text.map((line) => createHash("sha256").update(line).digest("base64url").slice(0, 22))
          : undefined;
      if (lines) lineBudget -= lines.length;
      if (text && !lines) partial = true;
      files.push({ path, digest: sha256Hex(bytes), lines });
    }
    return { rootId, rootDigest, partial, files };
  }
  return {
    rootId,
    rootDigest,
    isCurrent(mentions = []) {
      try { return physicalRootDigest() === rootDigest && mentions.every(verifyMention); }
      catch { return false; }
    },
    async mentions(input, signal) {
      const fragments: AgentPromptInput[] = [];
      let remaining = 16384;
      const seen = new Set<string>();
      for (const match of input.matchAll(
        /(?:^|\s)@(?:"([^"\r\n]+)"|([^\s#@"<>]+))(?:#L(\d+)(?:-L?(\d+))?)?(?=$|\s|[,;])/gu
      )) {
        if (fragments.length >= 8 || !remaining) break;
        const path = match[1] ?? match[2]!;
        const start = Number(match[3] ?? 1),
          end = Number(match[4] ?? (match[3] ? start : start + 199));
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start)
          throw new Error("Invalid file mention line range");
        const key = JSON.stringify([path, start, end]);
        if (seen.has(key)) continue;
        seen.add(key);
        const file = await authorized(path, maxTextBytes, signal);
        const lines = textLines(file.bytes);
        if (!lines) throw new Error("Mentioned file requires UTF-8 text");
        const content = Array.from(lines.slice(start - 1, Math.min(end, start + 199)).join(""))
          .slice(0, remaining)
          .join("");
        remaining -= Array.from(content).length;
        fragments.push({
          role: "untrusted_observation",
          source: "workspace.file_mention",
          id: file.path + "#L" + start,
          version: sha256Hex(file.bytes),
          taint: "untrusted_external",
          content: JSON.stringify({ path: file.path, startLine: start, content })
        });
      }
      return fragments;
    },
    snapshot,
    async compare(before, signal) {
      if (before.rootId !== rootId || (before.rootDigest && before.rootDigest !== rootDigest)) {
        throw new Error("Workspace root changed during turn");
      }
      const after = await snapshot(signal);
      const previous = new Map(before.files.map((f) => [f.path, f]));
      const next = new Map(after.files.map((f) => [f.path, f]));
      const changes: TurnDeliverablesSummary["changes"] = [];
      let partial = before.partial || after.partial;
      for (const path of [...new Set([...previous.keys(), ...next.keys()])].sort()) {
        const old = previous.get(path),
          current = next.get(path);
        if (old?.digest === current?.digest) continue;
        // A missing file in a partial scan may have fallen outside the budget.
        if ((!old && before.partial) || (!current && after.partial)) continue;
        const kind = !old ? "added" : !current ? "deleted" : "modified";
        const left = old ? old.lines : [],
          right = current ? current.lines : [];
        const diff = left && right ? diffArrays(left, right, { timeout: 100, maxEditLength: 10000 }) : undefined;
        if (!diff) partial = true;
        changes.push({
          path,
          kind,
          ...(diff && {
            addedLines: diff.reduce((n, d) => n + (d.added ? d.count : 0), 0),
            deletedLines: diff.reduce((n, d) => n + (d.removed ? d.count : 0), 0)
          })
        });
      }
      return { changes, partial };
    },
    async inspect(path, signal) {
      const target = resolveSandboxedWorkspacePath(root, path);
      const stat = await lstat(target.absolutePath);
      if (!stat.isFile()) throw new Error("Deliverable must be a regular file");
      const file = await authorized(path, 16 * 1024 * 1024, signal);
      return { path: file.path, byteLength: file.bytes.length, sha256: sha256Hex(file.bytes) };
    }
  };
}
