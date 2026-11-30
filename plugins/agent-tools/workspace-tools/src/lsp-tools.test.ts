import { readFileSync } from "node:fs";
import { WorkspaceChangeSets } from "./change-set-tools.js";
import { WorkspaceTransaction } from "./workspace-transaction.js";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import type { AgentToolScope } from "@kernelbrand/protocol";
import { configuredLspAdapters, createLspTools, type WorkspaceLspAdapter } from "./lsp-tools.js";
import { sha256Hex } from "./file-policy.js";

function fixture(root: string, adapters?: WorkspaceLspAdapter[]) {
  const scope: AgentToolScope = {
    instanceId: "test",
    target: "local",
    principalId: "tester",
    principalTrust: "owner_verified",
    audience: "only_owner",
    sessionId: "one"
  };
  const disposers: (() => Promise<void>)[] = [];
  const changes = new WorkspaceChangeSets(root,new WorkspaceTransaction(root));
  const tools = createLspTools(root, dispose => disposers.push(dispose), adapters, undefined, changes);
  function invoke(method: string, input: object, signal = new AbortController().signal) {
    const name = "workspace.lsp_" + method;
    return tools
      .find((t) => t.name === name)!
      .execute({ kind: "tool", id: "call", name, input }, signal, {
        audience: scope.audience,
        scope
      });
  }
  function query(method: string, path: string, line = 1, column = 1, signal?: AbortSignal) {
    return invoke(method, { path, line, column }, signal);
  }
  return { invoke, query, changes, scope, dispose: () => Promise.all(disposers.map(dispose => dispose())) };
}

it("previews a two-file TypeScript rename before the existing transaction applies it", async () => {
  const root=realpathSync(mkdtempSync(join(tmpdir(),"kernelbrand-rename-")));
  const {invoke,changes,scope,dispose}=fixture(root);
  try {
    writeFileSync(join(root,"lib.ts"),"export const answer = 42;\n");
    writeFileSync(join(root,"main.ts"),'import {answer} from "./lib";\nconsole.log(answer);\n');
    const result=await invoke("rename_preview",{path:"lib.ts",line:1,column:14,newName:"result"});
    expect(result).toMatchObject({status:"verified",value:{changeSetId:expect.any(String)}});
    if (result.status !== "verified") throw new Error("Rename preview failed");
    const {changeSetId}=result.value as {changeSetId:string};
    expect(readFileSync(join(root,"main.ts"),"utf8")).toContain("console.log(answer)");
    expect(changes.inspect(scope,changeSetId).files).toHaveLength(2);
    await changes.apply(scope,changeSetId,new AbortController().signal);
    expect(readFileSync(join(root,"main.ts"),"utf8")).toContain("console.log(result)");
    expect(readFileSync(join(root,"lib.ts"),"utf8")).toContain("const result");
  } finally { await dispose(); rmSync(root,{recursive:true,force:true}); }
});

it("checks JavaScript with JSDoc in a workspace without tsconfig", async () => {
  const root = mkdtempSync(join(tmpdir(), "kernelbrand-js-lsp-"));
  const { query, dispose } = fixture(root);
  try {
    writeFileSync(join(root, "types.js"), '/** @type {number} */\nexport const answer = "wrong";\n');
    expect(await query("diagnostics", "types.js")).toMatchObject({
      status: "verified", value: { diagnostics: [{ code: 2322, line: 2 }] }
    });
    writeFileSync(join(root, "types.js"), '/** @type {number} */\nexport const answer = 42;\n');
    expect(await query("diagnostics", "types.js")).toMatchObject({status: "verified", value: {diagnostics: []}});
  } finally {
    await dispose();
    rmSync(root, {recursive: true, force: true});
  }
});

it("navigates two TS documents and pulls fresh semantic diagnostics across edits", async () => {
  const root = mkdtempSync(join(tmpdir(), "kernelbrand-ts-lsp-"));
  const { invoke, query, dispose } = fixture(root);
  try {
    writeFileSync(join(root, "tsconfig.json"), '{"compilerOptions":{"strict":true},"files":["main.ts"]}');
    writeFileSync(join(root, "lib.ts"), 'export const number = "oops";\n');
    const main = 'import {number} from "./lib";\n/*😀*/ export const value: number = number;\n';
    writeFileSync(join(root, "main.ts"), main);
    const definition = await query("definition", "main.ts", 2, 37);
    expect(definition, JSON.stringify(definition)).toMatchObject({
      status: "verified",
      value: { locations: [{ path: "lib.ts", line: 1 }] }
    });
    expect(await invoke("symbols", { path: "main.ts", query: "number" })).toMatchObject({
      status: "verified", value: { symbols: [{ name: "number", kind: 14, path: "lib.ts", line: 1 }] }
    });
    expect(await query("references", "lib.ts", 1, 15)).toMatchObject({
      status: "verified",
      value: { locations: expect.arrayContaining([expect.objectContaining({ path: "main.ts", line: 2 })]) }
    });
    expect(await query("hover", "main.ts", 2, 37)).toMatchObject({
      status: "verified",
      value: { hover: expect.stringContaining("number") }
    });
    expect(await query("diagnostics", "main.ts")).toMatchObject({
      status: "verified",
      value: { sha256: sha256Hex(main), diagnostics: [{ code: 2322 }] }
    });
    writeFileSync(join(root, "lib.ts"), "export const number = 42;\n");
    expect(await query("diagnostics", "main.ts")).toMatchObject({
      status: "verified",
      value: { sha256: sha256Hex(main), diagnostics: [] }
    });
    rmSync(join(root, "lib.ts"));
    expect(await query("diagnostics", "main.ts")).toMatchObject({
      status: "verified", value: { diagnostics: [{ code: 2307 }] }
    });
    writeFileSync(join(root, "lib.ts"), "export const number = 43;\n");
    expect(await query("diagnostics", "main.ts")).toMatchObject({ status: "verified", value: { diagnostics: [] } });
    const updated = main.replace("value: number", "value: string");
    writeFileSync(join(root, "main.ts"), updated);
    expect(await query("diagnostics", "main.ts")).toMatchObject({
      status: "verified", value: { sha256: sha256Hex(updated), diagnostics: [{ code: 2322 }] }
    });
    const broken = "export const value = ;\n";
    writeFileSync(join(root, "main.ts"), broken);
    expect(await query("diagnostics", "main.ts")).toMatchObject({
      status: "verified", value: { sha256: sha256Hex(broken), diagnostics: expect.arrayContaining([expect.objectContaining({ code: 1109 })]) }
    });
    await dispose();
    expect(await query("diagnostics", "main.ts")).toMatchObject({ status: "failed" });
  } finally {
    await dispose();
    rmSync(root, { recursive: true, force: true });
  }
}, 15_000);

it("loads an Owner-configured stdio server at the nearest project and accepts scoped push diagnostics", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "kernelbrand-configured-lsp-")));
  const project = join(root, "package");
  mkdirSync(project);
  writeFileSync(join(project, "language.json"), "{}");
  writeFileSync(join(project, "entry.fixture"), "fixture");
  const projectUri = pathToFileURL(project).href;
  const rpc = pathToFileURL(createRequire(import.meta.url).resolve("vscode-jsonrpc/node.js")).href;
  const script = `
    import { createMessageConnection, StreamMessageReader, StreamMessageWriter } from ${JSON.stringify(rpc)};
    const conn = createMessageConnection(new StreamMessageReader(process.stdin), new StreamMessageWriter(process.stdout));
    let doc;
    const point = { line: 0, character: 0 };
    const range = { start: point, end: point };
    conn.onRequest("initialize", ({rootUri}) => {
      if (rootUri !== ${JSON.stringify(projectUri)}) throw new Error("Unexpected project root");
      return { capabilities: { positionEncoding: "utf-16", workspaceSymbolProvider: true, textDocumentSync: 1 } };
    });
    conn.onNotification("textDocument/didOpen", ({textDocument}) => {
      doc = textDocument;
      conn.sendNotification("textDocument/publishDiagnostics", {
        uri: doc.uri, version: doc.version + 1, diagnostics: [{message: "wrong version", range}]
      });
      conn.sendNotification("textDocument/publishDiagnostics", {
        uri: doc.uri, version: doc.version, diagnostics: [{message: "project warning", range}]
      });
    });
    conn.onRequest("workspace/symbol", () => [
      {name: "fixture", kind: 12, location: {uri: doc.uri, range}},
      {name: "outside", kind: 12, location: {uri: new URL("../../outside.fixture", doc.uri).href, range}}
    ]);
    conn.listen();
  `;
  const scriptPath = join(root, "stdio-fixture.mjs");
  writeFileSync(scriptPath, script);
  const { invoke, query, dispose } = fixture(root, configuredLspAdapters(JSON.stringify([{
    id: "fixture", command: process.execPath, args: [scriptPath],
    extensions: [".fixture"], languageId: "fixture", rootMarkers: ["language.json"]
  }])));
  try {
    expect(await query("diagnostics", "package/entry.fixture")).toMatchObject({
      status: "verified", value: { diagnostics: [{ message: "project warning", line: 1, column: 1 }] }
    });
    expect(await invoke("symbols", { path: "package/entry.fixture", query: "fixture" })).toMatchObject({
      status: "verified", value: { symbols: [{ name: "fixture", path: "package/entry.fixture" }] }
    });
    expect(await query("hover", "package/entry.fixture")).toMatchObject({
      status: "failed", error: "Language server does not support hover"
    });
  } finally {
    await dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

const goplsAvailable = spawnSync("gopls", ["version"], { stdio: "ignore", timeout: 5_000, windowsHide: true }).status === 0;
it.skipIf(!goplsAvailable)("uses real gopls for diagnostics, navigation and workspace symbols", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "kernelbrand-gopls-")));
  const { invoke, query, dispose } = fixture(root, configuredLspAdapters(JSON.stringify([{
    id: "gopls", command: "gopls", args: ["serve"], extensions: [".go"], languageId: "go", rootMarkers: ["go.mod"]
  }])));
  try {
    writeFileSync(join(root, "go.mod"), "module fixture.test/local\n\ngo 1.20\n");
    writeFileSync(join(root, "lib.go"), "package fixture\n\nfunc Value() int { return 42 }\n");
    writeFileSync(join(root, "main.go"), "package fixture\n\nfunc Example() string { return Value() }\n");
    expect(await query("diagnostics", "main.go")).toMatchObject({
      status: "verified", value: { diagnostics: expect.arrayContaining([expect.objectContaining({ line: 3 })]) }
    });
    expect(await query("definition", "main.go", 3, 33)).toMatchObject({
      status: "verified", value: { locations: [{ path: "lib.go", line: 3 }] }
    });
    expect(await invoke("symbols", { path: "main.go", query: "Value" })).toMatchObject({
      status: "verified", value: { symbols: expect.arrayContaining([expect.objectContaining({ name: "Value", path: "lib.go" })]) }
    });
  } finally {
    await dispose();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}, 40_000);

it("confines input files, project traversal, symlinks, and a replaced workspace root", async () => {
  const base = mkdtempSync(join(tmpdir(), "kernelbrand-ts-paths-"));
  const root = join(base, "workspace");
  const outside = join(base, "private");
  const directoryLink = process.platform === "win32" ? "junction" : "dir";
  mkdirSync(root);
  mkdirSync(outside);
  const { query, dispose } = fixture(root);
  try {
    writeFileSync(join(outside, "outside.ts"), 'export const privateCode = "secret-external-code";');
    symlinkSync(outside, join(root, "external"), directoryLink);
    writeFileSync(join(root, "tsconfig.json"), '{"include":["**/*.ts","../private/**/*.ts"]}');
    writeFileSync(join(root, "main.ts"), 'import {privateCode} from "./external/outside";\nconsole.log(privateCode);');
    expect(await query("hover", "../private/outside.ts")).toMatchObject({ status: "failed", error: expect.stringContaining("escapes") });
    expect(await query("hover", "external/outside.ts")).toMatchObject({ status: "failed", error: expect.stringContaining("Symlink target escapes") });
    expect(await query("diagnostics", "main.ts")).toMatchObject({ status: "verified", value: { diagnostics: [{ code: 2307 }] } });
    expect(await query("definition", "main.ts", 2, 14)).toMatchObject({ status: "verified", value: { locations: [{ path: "main.ts" }] } });
    const saved = join(base, "previous-workspace");
    renameSync(root, saved);
    symlinkSync(outside, root, directoryLink);
    expect(await query("hover", "outside.ts")).toMatchObject({ status: "failed", error: expect.stringContaining("root changed") });
  } finally {
    await dispose();
    rmSync(base, { recursive: true, force: true });
  }
}, 15_000);

it("cancels queued and in-flight requests independently and reaps the workers on unload", async () => {
  const directory = mkdtempSync(join(tmpdir(), "kernelbrand-lsp-cancel-"));
  const root = join(directory, "workspace");
  mkdirSync(root);
  const marker = join(directory, "busy");
  const outside = pathToFileURL(join(directory, "outside.ts")).href;
  const rpc = pathToFileURL(createRequire(import.meta.url).resolve("vscode-jsonrpc/node.js")).href;
  const script = `
    import { writeFileSync } from "node:fs";
    import { basename } from "node:path";
    import { fileURLToPath } from "node:url";
    import { createMessageConnection, StreamMessageReader, StreamMessageWriter } from ${JSON.stringify(rpc)};
    const conn = createMessageConnection(new StreamMessageReader(process.stdin), new StreamMessageWriter(process.stdout));
    let document;
    conn.onRequest("initialize", () => ({ capabilities: { positionEncoding: "utf-16" } }));
    conn.onNotification("textDocument/didOpen", ({textDocument}) => { document = textDocument; });
    conn.onRequest("textDocument/hover", () => {
      if (basename(fileURLToPath(document.uri)) === "hold.ts") {
        writeFileSync(${JSON.stringify(marker)}, String(process.pid));
        return new Promise(() => {});
      }
      return { contents: [{ language: "typescript", value: document.text }] };
    });
    conn.onRequest("textDocument/definition", () => {
      const point = { line: 0, character: 0 };
      const range = { start: point, end: point };
      return [{ targetUri: ${JSON.stringify(outside)}, targetSelectionRange: range }, { uri: document.uri, range }];
    });
    conn.listen();
  `;
  const workers: ReturnType<WorkspaceLspAdapter["start"]>[] = [];
  const adapter: WorkspaceLspAdapter = {
    id: "cancellation-fixture",
    languageId: () => "typescript",
    projectRoot: () => root,
    start() {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["pipe", "pipe", "ignore"] });
      workers.push(child);
      return child;
    }
  };
  const { query, dispose } = fixture(root, [adapter]);
  const active = new AbortController();
  try {
    writeFileSync(join(root, "hold.ts"), "0;");
    writeFileSync(join(root, "fresh.ts"), "42;");
    const blocked = query("hover", "hold.ts", 1, 1, active.signal);
    await expect.poll(() => existsSync(marker)).toBe(true);
    const queued = new AbortController();
    const skipped = query("hover", "fresh.ts", 1, 1, queued.signal);
    const next = query("hover", "fresh.ts");
    queued.abort(new Error("queued cancelled"));
    await expect(Promise.race([skipped, delay(1_000, "did not cancel", { ref: false })])).resolves.toEqual({
      status: "failed", error: "queued cancelled"
    });
    expect(workers).toHaveLength(1);
    expect(workers[0]!.killed).toBe(false);
    active.abort(new Error("in flight cancelled"));
    await expect(Promise.race([blocked, delay(1_000, "did not cancel", { ref: false })])).resolves.toEqual({
      status: "failed", error: "in flight cancelled"
    });
    expect(await next).toMatchObject({ status: "verified", value: { hover: "42;" } });
    expect(workers).toHaveLength(2);
    expect(workers[0]!.killed).toBe(true);
    expect(await query("definition", "fresh.ts")).toMatchObject({ status: "verified", value: { locations: [{ path: "fresh.ts" }] } });
    rmSync(marker);
    const remaining = query("hover", "hold.ts");
    await expect.poll(() => existsSync(marker)).toBe(true);
    await dispose();
    expect(await remaining).toMatchObject({ status: "failed", error: "Language service scope closed" });
    expect(workers[1]!.killed).toBe(true);
  } finally {
    active.abort();
    await dispose();
    rmSync(directory, { recursive: true, force: true });
  }
}, 15_000);
