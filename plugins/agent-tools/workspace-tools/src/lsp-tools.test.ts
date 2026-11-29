import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import type { AgentToolScope } from "@ai0/protocol";
import { createLspTools, type WorkspaceLspAdapter } from "./lsp-tools.js";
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
  const tools = createLspTools(root, dispose => disposers.push(dispose), adapters);
  function query(method: string, path: string, line = 1, column = 1, signal = new AbortController().signal) {
    const name = "workspace.lsp_" + method;
    return tools
      .find((t) => t.name === name)!
      .execute({ kind: "tool", id: "call", name, input: { path, line, column } }, signal, {
        audience: scope.audience,
        scope
      });
  }
  return { query, dispose: () => Promise.all(disposers.map(dispose => dispose())) };
}

it("checks JavaScript with JSDoc in a workspace without tsconfig", async () => {
  const root = mkdtempSync(join(tmpdir(), "ai0-js-lsp-"));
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
  const root = mkdtempSync(join(tmpdir(), "ai0-ts-lsp-"));
  const { query, dispose } = fixture(root);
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

it("confines input files, project traversal, symlinks, and a replaced workspace root", async () => {
  const base = mkdtempSync(join(tmpdir(), "ai0-ts-paths-"));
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
  const directory = mkdtempSync(join(tmpdir(), "ai0-lsp-cancel-"));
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
