import { z } from "zod";
import { zodValueSchema } from "@kernelbrand/sdk";
import type { AgentToolDefinition } from "@kernelbrand/protocol";
import { isSensitiveWorkspacePath, resolveSandboxedWorkspacePath } from "./sandbox-path.js";
import { runGitReadOnly } from "./git-tool.js";

const text = z
  .string()
  .min(1)
  .max(1024)
  .refine((value) => !/[\u0000-\u001f]/u.test(value));
const revision = z
  .string()
  .max(256)
  .regex(/^[\p{L}\p{N}_][\p{L}\p{N}_./~^@{}-]*$/u);
const count = z.number().int().min(1);
const log = z
  .object({
    path: text.optional(),
    maxCount: count.max(100).default(20),
    grep: text.optional(),
    author: text.optional(),
    since: text.optional()
  })
  .strict();
const show = z.object({ revision: text, path: text.optional(), maxBytes: count.max(262144).optional() }).strict();
const blame = z
  .object({ path: text, startLine: count.optional(), endLine: count.optional(), revision: revision.optional() })
  .strict();
const str = { type: "string" };
const format = "%H%x00%h%x00%an%x00%aI%x00%s";

export function createGitHistoryTools(root: string, defaultBytes: number): AgentToolDefinition[] {
  const file = (path: string) => resolveSandboxedWorkspacePath(root, path).relativePosixPath;
  async function git(args: string[], signal: AbortSignal, maxBytes = defaultBytes) {
    const result = await runGitReadOnly(root, args, signal, maxBytes);
    if (result.code !== 0) throw new Error(result.stderr.trim().slice(0, 512) || "Git command failed");
    return result;
  }
  async function commit(ref: string, signal: AbortSignal) {
    const resolved = await git(
      ["rev-parse", "--verify", "--end-of-options", revision.parse(ref) + "^{commit}"],
      signal,
      256
    );
    const hash = resolved.stdout.trim();
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(hash)) throw new Error("Invalid commit");
    return hash;
  }
  function tool<S extends z.ZodTypeAny>(
    name: string,
    description: string,
    schema: S,
    properties: Record<string, unknown>,
    required: string[],
    read: (args: z.output<S>, signal: AbortSignal) => Promise<unknown>
  ): AgentToolDefinition {
    return {
      name: "workspace." + name,
      description,
      capabilityRisk: "read_only_safe",
      resultTaint: "untrusted_external",
      concurrencySafe: true,
      inputSchema: zodValueSchema(schema, { type: "object", properties, required, additionalProperties: false }),
      resultSchema: zodValueSchema(z.object({}).passthrough(), { type: "object" }),
      async execute(call, signal) {
        try {
          return { status: "verified", value: await read(schema.parse(call.input), signal) };
        } catch (error) {
          signal.throwIfAborted();
          return { status: "failed", error: error instanceof Error ? error.message : String(error) };
        }
      },
      project: (value) => value
    };
  }
  return [
    tool(
      "git_log",
      "List workspace commit history, optionally filtered by file, author, time and subject.",
      log,
      { path: str, maxCount: { type: "integer", minimum: 1, maximum: 100 }, grep: str, author: str, since: str },
      [],
      async (args, signal) => {
        const filters = Object.entries({ grep: args.grep, author: args.author, since: args.since }).flatMap(
          ([k, v]) => (v ? ["--" + k + "=" + v] : [])
        );
        const result = await git(
          [
            "log",
            "-z",
            "--no-notes",
            "--fixed-strings",
            "--max-count=" + args.maxCount,
            "--format=" + format,
            ...filters,
            "--",
            args.path ? file(args.path) : "."
          ],
          signal
        );
        const fields = result.stdout.split("\0");
        const commits = [];
        for (let i = 0; i + 5 < fields.length; i += 5) {
          const [hash, shortHash, author, dateIso, subject] = fields.slice(i, i + 5);
          commits.push({ hash, shortHash, author, dateIso, subject });
        }
        return { commits, truncated: result.truncated };
      }
    ),
    tool(
      "git_show",
      "Show commit metadata and its bounded workspace diff, or a historical UTF-8 file at revision:path.",
      show,
      { revision: str, path: str, maxBytes: { type: "integer", minimum: 1, maximum: 262144 } },
      ["revision"],
      async (args, signal) => {
        const colon = args.revision.indexOf(":");
        if (colon >= 0 && args.path) throw new Error("Specify the file once");
        const ref = colon < 0 ? args.revision : args.revision.slice(0, colon);
        const hash = await commit(ref, signal);
        const target = colon < 0 ? args.path : args.revision.slice(colon + 1);
        const limit = Math.min(defaultBytes, args.maxBytes ?? defaultBytes);
        if (target !== undefined) {
          const path = file(target);
          const blob = await git(["cat-file", "blob", hash + ":./" + path], signal, limit);
          if (blob.stdout.includes("\0")) throw new Error("Historical file is binary");
          return { hash, path, content: blob.stdout, truncated: blob.truncated };
        }
        const family = await git(["rev-list", "--parents", "--max-count=1", hash], signal, 8192);
        const firstParent = family.stdout.trim().split(" ")[1];
        const revisions = firstParent ? [firstParent, hash] : [hash];
        const names = await git(
          [
            "diff-tree",
            "--root",
            "--no-commit-id",
            "--no-renames",
            "--relative",
            "-r",
            "--name-only",
            "-z",
            ...revisions,
            "--",
            "."
          ],
          signal,
          32768
        );
        const paths = names.stdout
          .split("\0")
          .slice(0, -1)
          .filter((p) => !isSensitiveWorkspacePath(p, root));
        const selected = paths.slice(0, 128);
        if (!selected.length && (await git(["rev-parse", "--show-prefix"],signal,8192)).stdout.trim()) {
          throw new Error("Commit has no visible changes in this workspace");
        }
        const summary = await git(["show", "-s", "--no-notes", "--format=%B", hash], signal, limit);
        const patch = selected.length
          ? await git(
              [
                "diff-tree",
                "--root", "--no-commit-id", "-r", "-p",
                "--no-renames",
                "--no-ext-diff",
                "--no-textconv",
                "--relative",
                ...revisions,
                "--",
                ...selected
              ],
              signal,
              limit
            )
          : undefined;
        return {
          hash,
          message: summary.stdout.trimEnd(),
          diff: patch?.stdout ?? "",
          truncated: summary.truncated || names.truncated || paths.length > selected.length || !!patch?.truncated
        };
      }
    ),
    tool(
      "git_blame",
      "Show commit attribution for a bounded range of lines in a workspace file.",
      blame,
      {
        path: str,
        revision: str,
        startLine: { type: "integer", minimum: 1 },
        endLine: { type: "integer", minimum: 1 }
      },
      ["path"],
      async (args, signal) => {
        const path = file(args.path);
        const start = args.startLine ?? 1;
        if (args.endLine !== undefined && args.endLine < start) throw new Error("Invalid line range");
        const result = await git(
          [
            "blame",
            "--no-textconv",
            "--line-porcelain",
            "-L",
            start + "," + (args.endLine ?? ""),
            ...(args.revision ? [await commit(args.revision, signal)] : []),
            "--",
            path
          ],
          signal
        );
        const lines = [];
        let line:
          | { hash: string; line: number; originalLine: number; author?: string; summary?: string }
          | undefined;
        for (const part of result.stdout.split("\n").slice(0, -1)) {
          const header = /^([a-f0-9]{40,64}) (\d+) (\d+)(?: \d+)?$/u.exec(part);
          if (header) line = { hash: header[1]!, originalLine: Number(header[2]), line: Number(header[3]) };
          else if (line && part.startsWith("author ")) line.author = part.slice(7);
          else if (line && part.startsWith("summary ")) line.summary = part.slice(8);
          else if (line && part.startsWith("\t")) {
            lines.push({ ...line, text: part.slice(1) });
            line = undefined;
          }
        }
        return { path, lines, truncated: result.truncated };
      }
    )
  ];
}
