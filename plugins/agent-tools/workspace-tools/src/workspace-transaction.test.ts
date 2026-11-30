import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentToolScope } from "@kernelbrand/protocol";
import { WorkspaceChangeSets } from "./change-set-tools.js";
import { buildWorkspaceChangePlan } from "./workspace-change-plan.js";
import { WorkspaceTransaction } from "./workspace-transaction.js";

const scope: AgentToolScope = {
  instanceId: "test-instance", target: "live", sessionId: "owner-session", principalId: "owner",
  principalTrust: "owner_verified", audience: "only_owner"
};
const signal = new AbortController().signal;

async function fixture(run: (root: string, state: string) => void | Promise<void>) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "kernelbrand-workspace-tx-")));
  const root = join(directory, "root");
  const state = join(directory, "state");
  mkdirSync(root);
  try {
    await run(root, state);
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 4 });
  }
}

async function withWindowsSharingLock(path: string, marker: string, modify: boolean, run: () => void) {
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
    $ErrorActionPreference = 'Stop'
    $locked = [IO.File]::Open($env:KERNELBRAND_TX_LOCKED_FILE, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::ReadWrite)
    try {
      [Console]::WriteLine('ready')
      for ($i = 0; $i -lt 500 -and ![IO.File]::Exists($env:KERNELBRAND_TX_RELEASE_MARKER); $i++) { Start-Sleep -Milliseconds 10 }
      Start-Sleep -Milliseconds 190
      ${modify ? "$bytes = [Text.Encoding]::UTF8.GetBytes('external'); $locked.SetLength(0); $locked.Write($bytes, 0, $bytes.Length); $locked.Flush()" : ""}
    } finally { $locked.Dispose() }
  `], { windowsHide: true, env: { ...process.env, KERNELBRAND_TX_LOCKED_FILE: path, KERNELBRAND_TX_RELEASE_MARKER: marker } });
  const exited = new Promise<number | null>(resolve => child.once("close", resolve));
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", code => reject(new Error(`Fixture exited before acquiring its file handle: ${code}`)));
      child.stdout.once("data", () => resolve());
    });
    run();
  } finally {
    if (!existsSync(marker)) writeFileSync(marker, "");
    expect(await exited).toBe(0);
  }
}

describe("workspace change set", () => {
  it("previews UTF-8 create, exact modify, delete and rename, then applies only in the same scope", () => fixture((root, state) => {
    writeFileSync(join(root, "edit.ts"), "let color='旧';\n");
    writeFileSync(join(root, "delete.ts"), "不要\n");
    writeFileSync(join(root, "old.ts"), "let moved=true;\n");
    const changes = new WorkspaceChangeSets(root, new WorkspaceTransaction(root, { stateRoot: state }));
    const preview = changes.preview(scope, [
      { kind: "create", path: "nested/new.ts", content: "let newContent='新';\n" },
      { kind: "modify", path: "edit.ts", edits: [{ target: "'旧'", replacement: "'新'" }] },
      { kind: "delete", path: "delete.ts" },
      { kind: "rename", path: "old.ts", to: "new-name.ts", content: "let moved=1;\n" }
    ]);
    expect(preview.files.map(file => file.kind)).toEqual(["create", "modify", "delete", "rename"]);
    expect(preview.files[1]?.diff).toContain("+let color='新';");
    expect(preview.files[3]?.diff).toContain("+++ b/new-name.ts");
    expect(readFileSync(join(root, "edit.ts"), "utf8")).toBe("let color='旧';\n");
    expect(() => changes.apply({ ...scope, target: "sandbox" }, preview.changeSetId, signal)).toThrow("unavailable");
    expect(() => changes.apply({ ...scope, sessionId: "outside" }, preview.changeSetId, signal)).toThrow("unavailable");
    const reopened = new WorkspaceChangeSets(root, new WorkspaceTransaction(root, { stateRoot: state }));
    expect(reopened.inspect(scope, preview.changeSetId)).toEqual(preview);
    reopened.apply(scope, preview.changeSetId, signal);
    expect(readFileSync(join(root, "edit.ts"), "utf8")).toBe("let color='新';\n");
    expect(readFileSync(join(root, "nested/new.ts"), "utf8")).toBe("let newContent='新';\n");
    expect(readFileSync(join(root, "new-name.ts"), "utf8")).toBe("let moved=1;\n");
    expect(existsSync(join(root, "old.ts"))).toBe(false);
    expect(existsSync(join(root, "delete.ts"))).toBe(false);
    expect(() => changes.apply(scope, preview.changeSetId, signal)).toThrow("unavailable");
  }));

  it("rolls back a failed second file and protects external writes since preview", () => fixture((root, state) => {
    writeFileSync(join(root, "a.ts"), "first");
    writeFileSync(join(root, "b.ts"), "second");
    const transaction = new WorkspaceTransaction(root, { stateRoot: state, beforeOperation(index) {
      if (index === 1) throw new Error("simulated failure");
    } });
    const changes = new WorkspaceChangeSets(root, transaction);
    const changesToPreview = [
      { kind: "modify" as const, path: "a.ts", content: "updated A" },
      { kind: "modify" as const, path: "b.ts", content: "updated B" }
    ];
    const preview = changes.preview(scope, changesToPreview);
    expect(() => changes.apply(scope, preview.changeSetId, signal)).toThrow("simulated failure");
    expect(readFileSync(join(root, "a.ts"), "utf8")).toBe("first");
    expect(readFileSync(join(root, "b.ts"), "utf8")).toBe("second");
    writeFileSync(join(root, "b.ts"), "external edit");
    expect(() => changes.apply(scope, preview.changeSetId, signal)).toThrow("since preview: b.ts");
    expect(readFileSync(join(root, "a.ts"), "utf8")).toBe("first");
    expect(readFileSync(join(root, "b.ts"), "utf8")).toBe("external edit");
  }));

  it.skipIf(process.platform !== "win32")("retries a transient Windows share denial and rechecks content before replacing", () => fixture(async (root, state) => {
    const path = join(root, "shared.ts");
    const edits = [{ kind: "modify" as const, path: "shared.ts", content: "edited" }];
    writeFileSync(path, "original");
    const firstMarker = join(root, "first-release");
    const first = new WorkspaceTransaction(root, { stateRoot: state, beforeOperation: () => writeFileSync(firstMarker, "") });
    const plan = buildWorkspaceChangePlan(root, edits);
    await withWindowsSharingLock(path, firstMarker, false, () => first.commit(plan.operations, signal));
    expect(readFileSync(path, "utf8")).toBe("edited");

    const secondMarker = join(root, "second-release");
    const second = new WorkspaceTransaction(root, { stateRoot: state, beforeOperation: () => writeFileSync(secondMarker, "") });
    const secondPlan = buildWorkspaceChangePlan(root, [{ ...edits[0]!, content: "second edit" }]);
    await withWindowsSharingLock(path, secondMarker, true, () => {
      expect(() => second.commit(secondPlan.operations, signal)).toThrow("shared.ts");
    });
    expect(readFileSync(path, "utf8")).toBe("external");
    expect(() => second.recover()).toThrow("shared.ts");
  }), 15_000);

  it("recovers after abrupt process exit and preserves conflicting external content", () => fixture((root, state) => {
    writeFileSync(join(root, "a.ts"), "first");
    writeFileSync(join(root, "b.ts"), "second");
    const crash = () => spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { WorkspaceTransaction } from ${JSON.stringify(new URL("./workspace-transaction.ts", import.meta.url).href)};
      import { buildWorkspaceChangePlan } from ${JSON.stringify(new URL("./workspace-change-plan.ts", import.meta.url).href)};
      const root = ${JSON.stringify(root)};
      const stateRoot = ${JSON.stringify(state)};
      const transaction = new WorkspaceTransaction(root, {
        stateRoot, beforeOperation(index) { if (index === 1) process.exit(73); }
      });
      const plan = buildWorkspaceChangePlan(root, [
        { kind: "modify", path: "a.ts", content: "interrupted update" },
        { kind: "modify", path: "b.ts", content: "unreached update" }
      ]);
      transaction.commit(plan.operations, new AbortController().signal);
    `], { encoding: "utf8", timeout: 20_000, windowsHide: true });
    const first = crash();
    expect(first.status, first.stderr).toBe(73);
    expect(readFileSync(join(root, "a.ts"), "utf8")).toBe("interrupted update");
    const transaction = new WorkspaceTransaction(root, { stateRoot: state });
    transaction.recover();
    expect(readFileSync(join(root, "a.ts"), "utf8")).toBe("first");
    expect(readFileSync(join(root, "b.ts"), "utf8")).toBe("second");

    const second = crash();
    expect(second.status, second.stderr).toBe(73);
    writeFileSync(join(root, "a.ts"), "external change after interruption");
    expect(() => transaction.recover()).toThrow("a.ts");
    expect(readFileSync(join(root, "a.ts"), "utf8")).toBe("external change after interruption");
    expect(readFileSync(join(root, "b.ts"), "utf8")).toBe("second");
    writeFileSync(join(root, "a.ts"), "interrupted update");
    transaction.recover();
    expect(readFileSync(join(root, "a.ts"), "utf8")).toBe("first");
  }));

  it("rejects sensitive, aliased, escaping, duplicate and linked mutations", () => fixture((root, state) => {
    const transaction = new WorkspaceTransaction(root, { stateRoot: state });
    const changes = new WorkspaceChangeSets(root, transaction);
    mkdirSync(join(root, "real"));
    symlinkSync(join(root, "real"), join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
    for (const path of [".env", "agents/host/vault/secrets.json", "souls/host/vault/secrets.json", "linked/change.ts",
      "../change.ts", "change.ts:stream", "dir./x.ts", "a/nul.txt"]) {
      expect(() => changes.preview(scope, [{ kind: "create", path, content: "invalid" }])).toThrow();
    }
    expect(() => buildWorkspaceChangePlan(root, [
      { kind: "create", path: "a.ts", content: "a" },
      { kind: "create", path: "a.ts", content: "b" }
    ])).toThrow("same or a parent path");
  }));
});
