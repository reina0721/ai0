import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { sameAgentToolScope, type AgentToolScope, type AgentToolDefinition, type WorkspaceLanguageResult } from "@kernelbrand/protocol";
import { zodValueSchema } from "@kernelbrand/sdk";
import { createMessageConnection, StreamMessageReader, StreamMessageWriter } from "vscode-jsonrpc/node.js";
import { z } from "zod";
import { sanitizeEnvironment, terminateProcessGroup } from "./child-process.js";
import { sha256Hex } from "./file-policy.js";
import { readLspFile, resolveLspPath } from "./lsp-files.js";

import { previewLanguageRename } from "./lsp-rename.js";
import type { WorkspaceChangeSets } from "./change-set-tools.js";

const methods = ["definition", "references", "hover", "diagnostic", "symbols", "rename"] as const;
type Method = (typeof methods)[number];
const point = z.object({ line: z.number().int().nonnegative(), character: z.number().int().nonnegative() });
const range = z.object({ start: point, end: point });
const locationValue = z.object({ uri: z.string(), range });
const locationLink = z.object({ targetUri: z.string(), targetSelectionRange: range });
const locations = z.union([locationValue, z.array(z.union([locationValue, locationLink])), z.null()]);
const diagnostic = z.object({
  message: z.string(),
  code: z.union([z.string(), z.number()]).optional(),
  range,
  severity: z.number().optional()
});
const diagnostics = z.object({ kind: z.literal("full"), items: z.array(diagnostic) });
const publishedDiagnostics = z.object({ uri: z.string(), version: z.number().nullable().optional(), diagnostics: z.array(diagnostic) });
const symbol = z.object({ name: z.string(), kind: z.number().int(), location: locationValue, containerName: z.string().optional() });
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
const renameInput = input.extend({ newName: z.string().min(1).max(256).regex(/^[^\s\u0000-\u001f]+$/u) });
const renameSchema = { ...schema, required:["path","newName"], properties:{...schema.properties,newName:{type:"string",maxLength:256}} };
const symbolsInput = z.object({
  path: z.string().min(1),
  query: z.string().min(1).max(200),
  maxResults: z.number().int().min(1).max(200).optional()
}).strict();
const symbolsSchema = {
  type: "object", required: ["path", "query"], additionalProperties: false,
  properties: {
    path: { type: "string", description: "An existing source file selecting a workspace project" },
    query: { type: "string", minLength: 1, maxLength: 200 },
    maxResults: { type: "integer", minimum: 1, maximum: 200 }
  }
};
type Location = { path: string; line: number; column: number };
function location(path: string, p: z.infer<typeof point>): Location {
  return { path, line: p.line + 1, column: p.character + 1 };
}

export interface WorkspaceLspAdapter {
  readonly id: string;
  readonly external?: boolean;
  languageId(path: string): string | undefined;
  projectRoot(workspaceRoot: string, file: string): string;
  start(workspaceRoot: string, project: string): ReturnType<typeof startTypescript>;
}
function lspEnvironment() {
  const env = sanitizeEnvironment(process.env);
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  return env;
}
function startTypescript(root: string, project: string) {
  const source = import.meta.url.endsWith(".ts");
  const serverFile = fileURLToPath(
    new URL(source ? "./lsp-ts-server.ts" : "./lsp-ts-server.js", import.meta.url)
  );
  return spawn(
    process.execPath,
    [
      ...(source ? ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href] : []),
      serverFile,
      root,
      project
    ],
    {
      env: lspEnvironment(),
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

const configuredServers = z.array(z.object({
  id: z.string().min(1).max(80),
  command: z.string().min(1).max(1024).refine(command => !command.includes("\0")),
  args: z.array(z.string().max(1024).refine(arg => !arg.includes("\0"))).max(64).default([]),
  extensions: z.array(z.string().regex(/^\.[a-z0-9_+-]+$/iu)).min(1).max(32),
  languageId: z.string().min(1).max(100),
  rootMarkers: z.array(z.string().regex(/^[\w.-]+$/u).refine(marker => marker !== "." && marker !== "..")).max(16).default([])
}).strict()).max(16);

export function configuredLspAdapters(config: string | undefined): WorkspaceLspAdapter[] {
  if (!config?.trim()) return [typescript];
  const specifications = configuredServers.parse(JSON.parse(config));
  if (new Set(specifications.map(server => server.id)).size !== specifications.length) throw new Error("Duplicate LSP server id");
  return [
    ...specifications.map((server): WorkspaceLspAdapter => {
      const extensions = new Set(server.extensions.map(extension => extension.toLowerCase()));
      return {
        id: "configured/" + server.id,
        external: true,
        start(_workspaceRoot, project) {
          return spawn(server.command, server.args, {
            cwd: project, env: lspEnvironment(), windowsHide: true,
            detached: process.platform !== "win32", stdio: ["pipe", "pipe", "ignore"]
          });
        },
        languageId: path => extensions.has(extname(path).toLowerCase()) ? server.languageId : undefined,
        projectRoot(root, file) {
          for (let dir = dirname(file); dir !== root && dirname(dir) !== dir; dir = dirname(dir)) {
            if (server.rootMarkers.some(marker => existsSync(join(dir, marker)))) return dir;
          }
          return root;
        }
      };
    }),
    typescript
  ];
}

type Query = { file: string; languageId: string } & (
  | { method: Exclude<Method, "symbols" | "rename">; line: number; column: number }
  | { method: "rename"; line:number; column:number; newName:string; sets:WorkspaceChangeSets; scope:AgentToolScope }
  | { method: "symbols"; query: string; maxResults: number }
);
type ServerCapabilities = {
  positionEncoding?: string;
  definitionProvider?: boolean | object;
  referencesProvider?: boolean | object;
  hoverProvider?: boolean | object;
  diagnosticProvider?: object;
  renameProvider?: boolean | object;
  workspaceSymbolProvider?: boolean | object;
};
const capabilityByMethod = {
  rename: "renameProvider", definition: "definitionProvider", references: "referencesProvider", hover: "hoverProvider", symbols: "workspaceSymbolProvider"
} as const;

function connect(adapter: WorkspaceLspAdapter, root: string, project: string) {
  const child = adapter.start(root, project);
  const rpc = createMessageConnection(
    new StreamMessageReader(child.stdout),
    new StreamMessageWriter(child.stdin)
  );
  let closed = false;
  const exited = new Promise<void>(resolve => child.once("close", () => resolve()));
  let version = 0;
  let capabilities: ServerCapabilities = {};
  let latestPublication: {
    uri: string; version: number;
    resolve: (diagnostics: z.infer<typeof diagnostic>[]) => void;
  } | undefined;
  function close() {
    if (closed) return;
    closed = true;
    rpc.dispose();
    if (adapter.external) {
      void terminateProcessGroup(child.pid, () => child.kill("SIGKILL")).catch(() => child.kill("SIGKILL"));
    } else {
      child.kill("SIGKILL");
    }
  }
  child.on("error", close);
  child.on("exit", close);
  // Closing the child during cancellation may race a pending stream write.
  child.stdin.on("error", close);
  const workspaceFolders = [{ uri: pathToFileURL(project).href, name: project }];
  rpc.onRequest("workspace/workspaceFolders", () => workspaceFolders);
  rpc.onRequest("workspace/configuration", (params: { items?: unknown[] } | undefined) =>
    (Array.isArray(params?.items) ? params.items : []).slice(0, 100).map(() => null));
  rpc.onNotification("textDocument/publishDiagnostics", (raw: unknown) => {
    const notification = publishedDiagnostics.safeParse(raw);
    if (!notification.success || !latestPublication) return;
    const value = notification.data;
    if (value.uri !== latestPublication.uri || (value.version != null && value.version !== latestPublication.version)) return;
    latestPublication.resolve(value.diagnostics);
  });
  rpc.listen();
  const ready = rpc
    .sendRequest<{ capabilities?: ServerCapabilities }>("initialize", {
      processId: process.pid,
      rootUri: workspaceFolders[0]!.uri,
      workspaceFolders,
      capabilities: {
        general: { positionEncodings: ["utf-16"] },
        textDocument: { diagnostic: {}, publishDiagnostics: { versionSupport: true } },
        workspace: { configuration: true, workspaceFolders: true }
      }
    })
    .then(async response => {
      capabilities = response.capabilities ?? {};
      if ((capabilities.positionEncoding ?? "utf-16") !== "utf-16") {
        throw new Error("Language server does not support UTF-16 positions");
      }
      await rpc.sendNotification("initialized", {});
    }).catch(error => {
      close();
      return error instanceof Error ? error : new Error(String(error));
    });

  async function query(query: Query, signal: AbortSignal): Promise<WorkspaceLanguageResult> {
    const { method, file, languageId } = query;
    signal.throwIfAborted();
    if (closed) throw new Error("Language server closed");
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    timeout.addEventListener("abort", close, { once: true });
    try {
      const initializationError = await ready;
      timeout.throwIfAborted();
      if (initializationError) throw initializationError;
      if (method !== "diagnostic" && (adapter.external || method === "symbols") && !capabilities[capabilityByMethod[method]]) {
        throw new Error("Language server does not support " + method);
      }
      const { absolutePath, relativePosixPath: at } = resolveLspPath(root, file);
      const uri = pathToFileURL(absolutePath).href;
      const bytes = readLspFile(absolutePath, () => resolveLspPath(root, file).absolutePath);
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      const current = ++version;
      const publication = method === "diagnostic" && adapter.external && !capabilities.diagnosticProvider
        ? new Promise<z.infer<typeof diagnostic>[]>(resolve => {
          latestPublication = { uri, version: current, resolve };
        })
        : undefined;
      const base = { path: at, version: current, sha256: sha256Hex(bytes) };
      try {
        await rpc.sendNotification("textDocument/didOpen", {
          textDocument: { uri, languageId, version: current, text }
        });
        if (query.method === "rename") {
          const reply = await rpc.sendRequest("textDocument/rename", {textDocument:{uri},
            position:{line:query.line-1,character:query.column-1}, newName:query.newName});
          timeout.throwIfAborted();
          const preview = previewLanguageRename(root, query.scope, query.sets, {uri,version:current,sha256:base.sha256}, reply);
          return { ...base, changeSetId: preview.changeSetId };
        }
        if (query.method === "symbols") {
          const entries = z.array(z.unknown()).nullable().parse(await rpc.sendRequest("workspace/symbol", { query: query.query }));
          return {
            ...base,
            symbols: (entries ?? []).slice(0, 500).flatMap(entry => {
              const checked = symbol.safeParse(entry);
              if (!checked.success) return [];
              const { name, kind, location: target, containerName } = checked.data;
              return authorizedLocation(target.uri, target.range.start).map(position => ({
                ...position, name, kind, ...(containerName ? { containerName } : {})
              }));
            }).slice(0, query.maxResults)
          };
        }
        if (method === "diagnostic") {
          const items = publication
            ? await waitWithAbort(publication, timeout)
            : diagnostics.parse(await rpc.sendRequest("textDocument/diagnostic", { textDocument: { uri } })).items;
          return {
            ...base,
            diagnostics: items.slice(0, 500).map(d => ({
              ...location(at, d.range.start), message: d.message, code: d.code, severity: d.severity
            }))
          };
        }
        const value = await rpc.sendRequest("textDocument/" + method, {
          textDocument: { uri },
          position: { line: query.line - 1, character: query.column - 1 },
          context: { includeDeclaration: true }
        });
        if (method === "hover") {
          const content = hover.parse(value)?.contents ?? [];
          const parts = Array.isArray(content) ? content : [content];
          return { ...base, hover: parts.map(part => typeof part === "string" ? part : part.value).join("\n") };
        }
        const targets = locations.parse(value);
        return {
          ...base,
          locations: (Array.isArray(targets) ? targets : targets ? [targets] : []).slice(0, 500).flatMap(entry =>
            "uri" in entry
              ? authorizedLocation(entry.uri, entry.range.start)
              : authorizedLocation(entry.targetUri, entry.targetSelectionRange.start)
          )
        };
      } finally {
        latestPublication = undefined;
        if (!closed) await rpc.sendNotification("textDocument/didClose", { textDocument: { uri } });
        timeout.throwIfAborted();
      }
    } catch (error) {
      timeout.throwIfAborted();
      throw error;
    } finally {
      timeout.removeEventListener("abort", close);
    }
  }
  function authorizedLocation(uri: string, start: z.infer<typeof point>): Location[] {
    try {
      return [location(resolveLspPath(root, fileURLToPath(uri)).relativePosixPath, start)];
    } catch {
      return [];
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

function createSession(adapter: WorkspaceLspAdapter, root: string, project: string, scope: AgentToolScope) {
  const lifetime = new AbortController();
  let connection: ReturnType<typeof connect> | undefined;
  let tail: Promise<unknown> = Promise.resolve();
  let pending = 0;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  return {
    scope,
    query(query: Query, signal: AbortSignal) {
      pending++;
      clearTimeout(idleTimer);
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
      return waitWithAbort(work, combined).finally(() => {
        pending--;
        if (!pending && !lifetime.signal.aborted) {
          idleTimer = setTimeout(() => connection?.close(), 60_000).unref();
        }
      });
    },
    async close() {
      clearTimeout(idleTimer);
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
  adapters = [typescript],
  onCloseScope?: (callback: (scope: AgentToolScope) => Promise<void>) => void,
  changeSets?: WorkspaceChangeSets
): AgentToolDefinition[] {
  const root = realpathSync(workspaceRoot);
  const sessions = new Map<string, ReturnType<typeof createSession>>();
  const retired = new Set<Promise<void>>();
  onCloseScope?.(async owner => {
    const closing = [...sessions].filter(([,session]) => sameAgentToolScope(session.scope,owner));
    for (const [key] of closing) sessions.delete(key);
    await Promise.all(closing.map(([,session]) => session.close()));
  });
  let disposed = false;
  onDispose?.(async () => {
    disposed = true;
    const closing = [...sessions.values()].map(session => session.close());
    sessions.clear();
    await Promise.all([...retired, ...closing]);
  });
  return methods.filter(method => method !== "rename" || changeSets).map((method) => ({
    name: "workspace.lsp_" + (method === "diagnostic" ? "diagnostics" : method === "rename" ? "rename_preview" : method),
    description: method === "symbols"
      ? "Find workspace symbols in the project selected by an existing source file."
      : "Query workspace language server for " + method + ". Line and UTF-16 column start at 1.",
    capabilityRisk: "read_only_safe",
    resultTaint: "untrusted_external",
    inputSchema: method === "rename" ? zodValueSchema(renameInput,renameSchema) : method === "symbols" ? zodValueSchema(symbolsInput, symbolsSchema) : zodValueSchema(input, schema),
    resultSchema: zodValueSchema(
      z.object({ path: z.string(), version: z.number(), sha256: z.string() }).passthrough(),
      { type: "object" }
    ),
    async execute(call, signal, context) {
      try {
        signal.throwIfAborted();
        const scope = context?.scope;
        if (disposed || !scope) throw new Error("Workspace language service scope unavailable");
        const args = method === "rename" ? {method, ...renameInput.parse(call.input)} : method === "symbols"
          ? { method, ...symbolsInput.parse(call.input) }
          : { method, ...input.parse(call.input) };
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
          session = createSession(adapter, root, project, scope);
          sessions.set(key, session);
        }
        return {
          status: "verified",
          value: await session.query(args.method === "rename" ? {
            method: args.method, file:absolutePath,languageId:adapter.languageId(absolutePath)!,line:args.line ?? 1,column:args.column ?? 1,
            newName:args.newName,scope,sets:changeSets!
          } : "query" in args ? {
            method: args.method, file: absolutePath, languageId: adapter.languageId(absolutePath)!,
            query: args.query, maxResults: args.maxResults ?? 50
          } : {
            method: args.method, file: absolutePath, languageId: adapter.languageId(absolutePath)!,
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
