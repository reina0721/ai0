import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { zodValueSchema } from "@kernelbrand/sdk";
import { z } from "zod";
import { resolveSandboxedWorkspacePath } from "./sandbox-path.js";
import { IGNORED_SEARCH_DIRS, sha256Hex } from "./file-policy.js";
import { searchWorkspaceFiles } from "./workspace-search.js";
import type { AgentToolDefinition } from "@kernelbrand/protocol";

const ListDirectoryInputSchema = z.object({
  path: z.string().optional(),
  maxDepth: z.number().int().min(1).max(4).optional()
});
const ListDirectoryResultSchema = z.object({
  root: z.string(),
  entries: z.array(
    z.object({
      path: z.string(),
      kind: z.enum(["file", "directory"]),
      sizeBytes: z.number().int().nonnegative().optional()
    })
  ),
  truncated: z.boolean()
});

const ReadFileInputSchema = z.object({
  path: z.string().min(1),
  startLine: z.number().int().min(1).optional(),
  endLine: z.number().int().min(1).optional()
});
const ReadFileResultSchema = z.object({
  path: z.string(),
  totalLines: z.number().int().nonnegative(),
  startLine: z.number().int().nonnegative(),
  endLine: z.number().int().nonnegative(),
  truncated: z.boolean(),
  sha256: z.string(),
  content: z.string()
});

const SearchFilesInputSchema = z.object({
  path: z.string().optional(),
  filePattern: z.string().optional(),
  contentQuery: z.string().optional(),
  maxResults: z.number().int().min(1).max(200).optional(),
  isRegex: z.boolean().optional(),
  caseSensitive: z.boolean().optional(),
  contextLines: z.number().int().min(0).max(5).optional()
});
const SearchFilesResultSchema = z.object({
  matches: z.array(
    z.object({
      path: z.string(),
      line: z.number().int().positive().optional(),
      preview: z.string().optional(),
      context: z.array(z.object({ line: z.number().int().positive(), preview: z.string() })).optional()
    })
  ),
  truncated: z.boolean()
});

const GlobFilesInputSchema = z.object({
  pattern: z.string().min(1),
  path: z.string().optional(),
  maxResults: z.number().int().min(1).max(200).optional()
});
const GlobFilesResultSchema = z.object({
  pattern: z.string(),
  matches: z.array(
    z.object({
      path: z.string(),
      sizeBytes: z.number().int().nonnegative(),
      mtimeMs: z.number()
    })
  ),
  truncated: z.boolean()
});

function globToRegExp(globPattern: string): RegExp {
  const normalized = globPattern.trim().replace(/\\/gu, "/").replace(/^\.\/+/u, "");
  let regex = "^";
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i]!;
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          regex += "(?:.+/)?";
          i += 3;
        } else {
          regex += ".*";
          i += 2;
        }
      } else {
        regex += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      regex += "[^/]";
      i += 1;
    } else if (ch === "{") {
      const close = normalized.indexOf("}", i + 1);
      if (close !== -1) {
        const alts = normalized
          .slice(i + 1, close)
          .split(",")
          .map((s) => s.replace(/[.+^$|()[\]\\]/gu, "\\$&"));
        regex += `(?:${alts.join("|")})`;
        i = close + 1;
      } else {
        regex += "\\{";
        i += 1;
      }
    } else if (".+^$|()[]\\".includes(ch)) {
      regex += `\\${ch}`;
      i += 1;
    } else {
      regex += ch;
      i += 1;
    }
  }
  regex += "$";
  return new RegExp(regex, "iu");
}

export function createReadTools(workspaceRoot: string, maxReadBytes: number): AgentToolDefinition[] {
  return [
    {
      name: "workspace.list_directory",
      description: "List files and subdirectories inside the configured workspace sandbox.",
      capabilityRisk: "read_only_safe",
      inputSchema: zodValueSchema(ListDirectoryInputSchema, {
        type: "object",
        properties: {
          path: { type: "string" },
          maxDepth: { type: "integer", minimum: 1, maximum: 4 }
        },
        additionalProperties: false
      }),
      resultSchema: zodValueSchema(ListDirectoryResultSchema, {
        type: "object",
        required: ["root", "entries", "truncated"],
        properties: {
          root: { type: "string" },
          entries: {
            type: "array",
            items: {
              type: "object",
              required: ["path", "kind"],
              properties: {
                path: { type: "string" },
                kind: { type: "string", enum: ["file", "directory"] },
                sizeBytes: { type: "integer" }
              }
            }
          },
          truncated: { type: "boolean" }
        }
      }),
      execute(call) {
        try {
          const input = ListDirectoryInputSchema.parse(call.input ?? {});
          const targetDir = resolveSandboxedWorkspacePath(workspaceRoot, input.path ?? ".", true);
          if (!existsSync(targetDir.absolutePath) || !statSync(targetDir.absolutePath).isDirectory()) {
            return { status: "failed", error: `Directory not found: ${targetDir.relativePosixPath}` };
          }
          const maxDepth = input.maxDepth ?? 2;
          const maxEntries = 200;
          const entries: Array<{ path: string; kind: "file" | "directory"; sizeBytes?: number }> = [];
          let truncated = false;

          const walk = (dir: string, depth: number) => {
            if (depth > maxDepth || truncated) return;
            const dirEntries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
              a.name.localeCompare(b.name)
            );
            for (const item of dirEntries) {
              if (truncated) return;
              if (IGNORED_SEARCH_DIRS.has(item.name)) continue;
              const full = join(dir, item.name);
              let resolved;
              try {
                resolved = resolveSandboxedWorkspacePath(workspaceRoot, full, item.isDirectory());
              } catch {
                continue;
              }
              if (item.isDirectory()) {
                entries.push({ path: resolved.relativePosixPath, kind: "directory" });
                if (entries.length >= maxEntries) {
                  truncated = true;
                  return;
                }
                if (depth < maxDepth) walk(resolved.absolutePath, depth + 1);
              } else if (item.isFile()) {
                const sizeBytes = statSync(resolved.absolutePath).size;
                entries.push({ path: resolved.relativePosixPath, kind: "file", sizeBytes });
                if (entries.length >= maxEntries) {
                  truncated = true;
                  return;
                }
              }
            }
          };

          walk(targetDir.absolutePath, 1);
          return {
            status: "verified",
            value: {
              root: targetDir.relativePosixPath,
              entries,
              truncated
            }
          };
        } catch (error) {
          return { status: "failed", error: error instanceof Error ? error.message : String(error) };
        }
      },
      project: (value) => value
    },
    {
      name: "workspace.read_file",
      description: "Read UTF-8 text from a file within the configured workspace with optional 1-based line range.",
      capabilityRisk: "read_only_safe",
      inputSchema: zodValueSchema(ReadFileInputSchema, {
        type: "object",
        required: ["path"],
        properties: {
          path: { type: "string" },
          startLine: { type: "integer", minimum: 1 },
          endLine: { type: "integer", minimum: 1 }
        },
        additionalProperties: false
      }),
      resultSchema: zodValueSchema(ReadFileResultSchema, {
        type: "object",
        required: ["path", "totalLines", "startLine", "endLine", "truncated", "sha256", "content"],
        properties: {
          path: { type: "string" },
          totalLines: { type: "integer" },
          startLine: { type: "integer" },
          endLine: { type: "integer" },
          truncated: { type: "boolean" },
          sha256: { type: "string" },
          content: { type: "string" }
        }
      }),
      execute(call) {
        try {
          const input = ReadFileInputSchema.parse(call.input);
          const { absolutePath, relativePosixPath } = resolveSandboxedWorkspacePath(workspaceRoot, input.path);
          if (!existsSync(absolutePath) || !statSync(absolutePath).isFile()) {
            return { status: "failed", error: `File not found: ${relativePosixPath}` };
          }
          const buffer = readFileSync(absolutePath);
          const digest = sha256Hex(buffer);
          const rawText = buffer.toString("utf8");
          const allLines = rawText.split(/\r?\n/u);
          const start = Math.min(allLines.length, Math.max(1, input.startLine ?? 1));
          const end = Math.min(allLines.length, Math.max(start, input.endLine ?? allLines.length));
          const numbered = allLines
            .slice(start - 1, end)
            .map((line, idx) => `${start + idx}: ${line}`)
            .join("\n");
          const truncated = Buffer.byteLength(numbered, "utf8") > maxReadBytes;
          const content = truncated ? Buffer.from(numbered, "utf8").subarray(0, maxReadBytes).toString("utf8") : numbered;
          return {
            status: "verified",
            value: {
              path: relativePosixPath,
              totalLines: allLines.length,
              startLine: allLines.length === 0 ? 0 : start,
              endLine: allLines.length === 0 ? 0 : end,
              truncated,
              sha256: digest,
              content
            }
          };
        } catch (error) {
          return { status: "failed", error: error instanceof Error ? error.message : String(error) };
        }
      },
      project: (value) => value
    },
    {
      name: "workspace.search_files",
      description: "Search file names and optional text/regex matches inside the configured workspace.",
      capabilityRisk: "read_only_safe",
      inputSchema: zodValueSchema(SearchFilesInputSchema, {
        type: "object",
        properties: {
          path: { type: "string" },
          filePattern: { type: "string" },
          contentQuery: { type: "string" },
          maxResults: { type: "integer", minimum: 1, maximum: 200 },
          isRegex: { type: "boolean", description: "Whether contentQuery is a JavaScript regular expression. Defaults to true." },
          caseSensitive: { type: "boolean", description: "Whether to match content case-sensitively. Defaults to true." },
          contextLines: { type: "integer", minimum: 0, maximum: 5 }
        },
        additionalProperties: false
      }),
      resultSchema: zodValueSchema(SearchFilesResultSchema, {
        type: "object",
        required: ["matches", "truncated"],
        properties: {
          matches: {
            type: "array",
            items: {
              type: "object",
              required: ["path"],
              properties: {
                path: { type: "string" },
                line: { type: "integer" },
                preview: { type: "string" },
                context: {
                  type: "array",
                  items: {
                    type: "object", required: ["line", "preview"],
                    properties: { line: { type: "integer" }, preview: { type: "string" } }
                  }
                }
              }
            }
          },
          truncated: { type: "boolean" }
        }
      }),
      async execute(call, signal) {
        try {
          const input = SearchFilesInputSchema.parse(call.input ?? {});
          const value = await searchWorkspaceFiles(workspaceRoot, input, maxReadBytes * 4, signal);
          return { status: "verified", value };
        } catch (error) {
          signal.throwIfAborted();
          return { status: "failed", error: error instanceof Error ? error.message : String(error) };
        }
      },
      project: (value) => value
    },
    {
      name: "workspace.glob_files",
      description: "Find workspace files by glob pattern (supports *, **, ?, {a,b}), sorted newest first.",
      capabilityRisk: "read_only_safe",
      inputSchema: zodValueSchema(GlobFilesInputSchema, {
        type: "object",
        required: ["pattern"],
        properties: {
          pattern: { type: "string" },
          path: { type: "string" },
          maxResults: { type: "integer", minimum: 1, maximum: 200 }
        },
        additionalProperties: false
      }),
      resultSchema: zodValueSchema(GlobFilesResultSchema, {
        type: "object",
        required: ["pattern", "matches", "truncated"],
        properties: {
          pattern: { type: "string" },
          matches: {
            type: "array",
            items: {
              type: "object",
              required: ["path", "sizeBytes", "mtimeMs"],
              properties: {
                path: { type: "string" },
                sizeBytes: { type: "integer" },
                mtimeMs: { type: "number" }
              }
            }
          },
          truncated: { type: "boolean" }
        }
      }),
      execute(call) {
        try {
          const input = GlobFilesInputSchema.parse(call.input);
          const startTarget = resolveSandboxedWorkspacePath(workspaceRoot, input.path ?? ".", true);
          if (!existsSync(startTarget.absolutePath) || !statSync(startTarget.absolutePath).isDirectory()) {
            return { status: "failed", error: `Directory not found: ${startTarget.relativePosixPath}` };
          }
          const matcher = globToRegExp(input.pattern);
          const maxResults = input.maxResults ?? 100;
          const allMatched: Array<{ path: string; sizeBytes: number; mtimeMs: number }> = [];

          const walk = (dir: string) => {
            for (const entry of readdirSync(dir, { withFileTypes: true })) {
              if (IGNORED_SEARCH_DIRS.has(entry.name)) continue;
              const full = join(dir, entry.name);
              let resolved;
              try {
                resolved = resolveSandboxedWorkspacePath(workspaceRoot, full, entry.isDirectory());
              } catch {
                continue;
              }
              if (entry.isDirectory()) {
                walk(resolved.absolutePath);
              } else if (entry.isFile()) {
                const relFromStart =
                  startTarget.relativePosixPath === "."
                    ? resolved.relativePosixPath
                    : resolved.relativePosixPath.slice(startTarget.relativePosixPath.length + 1);
                if (matcher.test(relFromStart) || matcher.test(resolved.relativePosixPath)) {
                  const st = statSync(resolved.absolutePath);
                  allMatched.push({
                    path: resolved.relativePosixPath,
                    sizeBytes: st.size,
                    mtimeMs: st.mtimeMs
                  });
                }
              }
            }
          };

          walk(startTarget.absolutePath);
          allMatched.sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path));
          const truncated = allMatched.length > maxResults;
          return {
            status: "verified",
            value: {
              pattern: input.pattern,
              matches: allMatched.slice(0, maxResults),
              truncated
            }
          };
        } catch (error) {
          return { status: "failed", error: error instanceof Error ? error.message : String(error) };
        }
      },
      project: (value) => value
    }
  ];
}
