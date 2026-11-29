import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { AgentToolDefinition, WorkspaceLanguageResult } from "@ai0/protocol";
import { zodValueSchema } from "@ai0/sdk";
import { createMessageConnection, StreamMessageReader, StreamMessageWriter } from "vscode-jsonrpc/node.js";
import { z } from "zod";
import { sanitizeEnvironment } from "./child-process.js";
import { sha256Hex } from "./file-policy.js";
import { readLspFile, resolveLspPath } from "./lsp-files.js";

const methods = ["definition", "references", "hover", "diagnostic"] as const;
type Method = (typeof methods)[number];
const point = z.object({ line: z.number().int().nonnegative(), character: z.number().int().nonnegative() });
const range = z.object({ start: point, end: point });
const locationValue = z.object({ uri: z.string(), range });
const locationLink = z.object({ targetUri: z.string(), targetSelectionRange: range });
const locations = z.union([locationValue, z.array(z.union([locationValue, locationLink])), z.null()]);
const diagnostics = z.object({
  kind: z.literal("full"),
  items: z.array(
    z.object({
      message: z.string(),
      code: z.union([z.string(), z.number()]).optional(),
      range,
      severity: z.number().optional()
    })
  )
});
const hoverPart = z.union([z.string(), z.object({ value: z.string() })]);
const hover = z.object({ contents: z.union([hoverPart, z.array(hoverPart)]) }).nullable();
const input = z
  .object({
    path: z.string().min(1),
    line: z.number().int().positive().optional(),
    column: z.number().int().positive().optional()
  })
  .strict();
const schema = {
  type: "object",
  required: ["path"],
  properties: {
    path: { type: "string" },
    line: { type: "integer", minimum: 1 },
    column: { type: "integer", minimum: 1 }
  },
  additionalProperties: false
};
type Location = { path: string; line: number; column: number };
function location(path: string, p: z.infer<typeof point>): Location {
  return { path, line: p.line + 1, column: p.character + 1 };
}

export interface WorkspaceLspAdapter {
  readonly id: string;
  languageId(path: string): string | undefined;
  projectRoot(workspaceRoot: string, file: string): string;
  start(workspaceRoot: string, project: string): ReturnType<typeof startTypescript>;
}
function startTypescript(root: string, project: string) {
  const source = import.meta.url.endsWith(".ts");
  const serverFile = fileURLToPath(
    new URL(source ? "./lsp-ts-server.ts" : "./lsp-ts-server.js", import.meta.url)
  );
  const env = sanitizeEnvironment(process.env);
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  return spawn(
    process.execPath,
    [
      ...(source ? ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href] : []),
      serverFile,
      root,
      project
    ],
    {
      env,
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"]
    }
  );
}
const typescript: WorkspaceLspAdapter = {
  id: "typescript",
  start: startTypescript,
  languageId(path) {
    if (/\.tsx$/i.test(path)) return "typescriptreact";
    if (/\.jsx$/i.test(path)) return "javascriptreact";
    if (/\.[cm]?ts$/i.test(path)) return "typescript";
    if (/\.[cm]?js$/i.test(path)) return "javascript";
  },
  projectRoot(root, file) {
    for (let dir = dirname(file); dir !== root && dirname(dir) !== dir; dir = dirname(dir)) {
      if (existsSync(join(dir, "tsconfig.json")) || existsSync(join(dir, "jsconfig.json"))) return dir;
    }
    return root;
  }
};
type Query = { method: Method; file: string; languageId: string; line: number; column: number };

function connect(adapter: WorkspaceLspAdapter, root: string, project: string) {
  const child = adapter.start(root, project);
  const rpc = createMessageConnection(
    new StreamMessageReader(child.stdout),
    new StreamMessageWriter(child.stdin)
  );
  let closed = false;
  const exited = new Promise<void>(resolve => child.once("close", () => resolve()));
  let version = 0;
  function close() {
    if (closed) return;
    closed = true;
    rpc.dispose();
    child.kill("SIGKILL");
  }
  child.on("error", close);
  child.on("exit", close);
  // Closing the child during cancellation may race a pending stream write.
  child.stdin.on("error", close);
  rpc.listen();
  const ready = rpc
    .sendRequest<{ capabilities?: { positionEncoding?: string } }>("initialize", {
      processId: process.pid,
      rootUri: pathToFileURL(project).href,
      capabilities: { general: { positionEncodings: ["utf-16"] }, textDocument: { diagnostic: {} } }
    })
    .then(async response => {
      if ((response.capabilities?.positionEncoding ?? "utf-16") !== "utf-16") {
        throw new Error("Language server does not support UTF-16 positions");
      }
      await rpc.sendNotification("initialized", {});
    }).catch(error => {
      close();
      return error instanceof Error ? error : new Error(String(error));
    });

  async function query({ method, file, languageId, line, column }: Query, signal: AbortSignal): Promise<WorkspaceLanguageResult> {
    signal.throwIfAborted();
    if (closed) throw new Error("Language server closed");
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    timeout.addEventListener("abort", close, { once: true });
    try {
      const initializationError = await ready;
      timeout.throwIfAborted();
      if (initializationError) throw initializationError;
      const { absolutePath, relativePosixPath: at } = resolveLspPath(root, file);
      const uri = pathToFileURL(absolutePath).href;
      const bytes = readLspFile(absolutePath, () => resolveLspPath(root, file).absolutePath);
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      const current = ++version;
      await rpc.sendNotification("textDocument/didOpen", {
        textDocument: { uri, languageId, version: current, text }
      });
      let value: unknown;
      try {
        value = await rpc.sendRequest("textDocument/" + method, {
          textDocument: { uri },
          position: { line: line - 1, character: column - 1 },
          context: { includeDeclaration: true }
        });
      } finally {
        if (!closed) await rpc.sendNotification("textDocument/didClose", { textDocument: { uri } });
      }
      timeout.throwIfAborted();
      const base = { path: at, version: current, sha256: sha256Hex(bytes) };
      if (method === "diagnostic") {
        return {
          ...base,
          diagnostics: diagnostics.parse(value).items.map(d => ({
            ...location(at, d.range.start), message: d.message, code: d.code, severity: d.severity
          }))
        };
      }
      if (method === "hover") {
        const content = hover.parse(value)?.contents ?? [];
        const parts = Array.isArray(content) ? content : [content];
        return { ...base, hover: parts.map(part => typeof part === "string" ? part : part.value).join("\n") };
      }
      const targets = locations.parse(value);
      return {
        ...base,
        locations: (Array.isArray(targets) ? targets : targets ? [targets] : []).flatMap(entry => {
          try {
            const uri = "uri" in entry ? entry.uri : entry.targetUri;
            const start = "range" in entry ? entry.range.start : entry.targetSelectionRange.start;
            return [location(resolveLspPath(root, fileURLToPath(uri)).relativePosixPath, start)];
          } catch {
            return [];
          }
        })
      };
    } catch (error) {
      timeout.throwIfAborted();
      throw error;
    } finally {
      timeout.removeEventListener("abort", close);
    }
  }
  return { query, close, exited, closed: () => closed };
}

function waitWithAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function createSession(adapter: WorkspaceLspAdapter, root: string, project: string) {
  const lifetime = new AbortController();
  let connection: ReturnType<typeof connect> | undefined;
  let tail: Promise<unknown> = Promise.resolve();
  let pending = 0;
  return {
    query(query: Query, signal: AbortSignal) {
      pending++;
      const combined = AbortSignal.any([signal, lifetime.signal]);
      const work = tail.then(async () => {
        combined.throwIfAborted();
        if (connection?.closed()) {
          await connection.exited;
          combined.throwIfAborted();
          connection = undefined;
        }
        connection ??= connect(adapter, root, project);
        return connection.query(query, combined);
      });
      tail = work.catch(() => undefined);
      return waitWithAbort(work, combined).finally(() => { pending--; });
    },
    async close() {
      lifetime.abort(new Error("Language service scope closed"));
      connection?.close();
      await connection?.exited;
    },
    busy: () => pending > 0
  };
}

export function createLspTools(
  workspaceRoot: string,
  onDispose?: (dispose: () => Promise<void>) => void,
  adapters = [typescript]
): AgentToolDefinition[] {
  const root = realpathSync(workspaceRoot);
  const sessions = new Map<string, ReturnType<typeof createSession>>();
  const retired = new Set<Promise<void>>();
  let disposed = false;
  onDispose?.(async () => {
    disposed = true;
    const closing = [...sessions.values()].map(session => session.close());
    sessions.clear();
    await Promise.all([...retired, ...closing]);
  });
  return methods.map((method) => ({
    name: "workspace.lsp_" + (method === "diagnostic" ? "diagnostics" : method),
    description: "Query workspace language server for " + method + ". Line and UTF-16 column start at 1.",
    capabilityRisk: "read_only_safe",
    resultTaint: "untrusted_external",
    inputSchema: zodValueSchema(input, schema),
    resultSchema: zodValueSchema(
      z.object({ path: z.string(), version: z.number(), sha256: z.string() }).passthrough(),
      { type: "object" }
    ),
    async execute(call, signal, context) {
      try {
        signal.throwIfAborted();
        const scope = context?.scope;
        if (disposed || !scope) throw new Error("Workspace language service scope unavailable");
        const args = input.parse(call.input);
        const { absolutePath } = resolveLspPath(root, args.path);
        const adapter = adapters.find((a) => a.languageId(absolutePath));
        if (!adapter) throw new Error("No language server for this file");
        const project = resolveLspPath(
          root,
          adapter.projectRoot(root, absolutePath),
          true
        ).absolutePath;
        const key = JSON.stringify([
          scope.instanceId,
          scope.target,
          scope.sessionId,
          scope.principalId,
          scope.principalTrust,
          scope.audience,
          adapter.id,
          project
        ]);
        let session = sessions.get(key);
        if (!session) {
          if (sessions.size >= 8) {
            const idle = [...sessions].find(([, current]) => !current.busy());
            if (!idle) throw new Error("Workspace language servers busy");
            sessions.delete(idle[0]);
            const closing = idle[1].close();
            retired.add(closing);
            void closing.finally(() => retired.delete(closing));
          }
          session = createSession(adapter, root, project);
          sessions.set(key, session);
        }
        return {
          status: "verified",
          value: await session.query({
            method, file: absolutePath, languageId: adapter.languageId(absolutePath)!,
            line: args.line ?? 1, column: args.column ?? 1
          }, signal)
        };
      } catch (error) {
        return { status: "failed", error: error instanceof Error ? error.message : String(error) };
      }
    },
    project: (value) => value
  }));
}
