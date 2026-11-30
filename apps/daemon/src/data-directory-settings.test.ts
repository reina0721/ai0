import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  addSourceApiKey, getHostInfrastructureFilePath, initializeInstanceDirectory, InstanceDirectoryLayout,
  readHostInfrastructureConfig, readHostVaultKey
} from "@kernelbrand/storage";
import { validateDataDirectory } from "../../../scripts/data-directory.mjs";
import { createDefaultDaemonRuntime } from "./compose-daemon.js";
import { createUnifiedDaemonHttpApp } from "./daemon-http.js";
import { DataDirectorySettings } from "./data-directory-settings.js";

const roots: string[] = [];
beforeEach(() => {
  vi.stubEnv("PRODUCT_NAME", undefined);
  vi.stubEnv("PRODUCT_ID", undefined);
  vi.stubEnv("DIRECTORY_TEST_DATA_DIR", undefined);
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "data-directory-test-"));
  roots.push(root);
  mkdirSync(join(root, "config"));
  writeFileSync(join(root, "config", "product.defaults.env"), "PRODUCT_NAME=Directory Test\nPRODUCT_ID=directory-test\n");
  return root;
}
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("resolves relative settings against the project and preserves unrelated dotenv assignments", () => {
  const root = fixture();
  const file = join(root, ".env");
  const retained = "# sample\r\nOTHER='one\r\nDIRECTORY_TEST_DATA_DIR=inside-multiline\r\nthree'\r\n";
  writeFileSync(file, retained + "export DIRECTORY_TEST_DATA_DIR='./.local-data/old'\r\n");
  const settings = new DataDirectorySettings({ root, env: {} });
  const saved = settings.setPath("./.local-data/private #data");
  expect(saved).toMatchObject({
    activePath: join(root, ".local-data", "old"), configuredPath: join(root, ".local-data", "private #data"),
    activeSource: "dotenv", source: "dotenv", restartRequired: true
  });
  expect(readFileSync(file, "utf8")).toContain(retained);
  expect(new DataDirectorySettings({ root, env: {} }).activePath).toBe(saved.configuredPath);
  const processOverride = new DataDirectorySettings({ root, env: { DIRECTORY_TEST_DATA_DIR: "./.local-data/environment" } });
  expect(processOverride.setPath(null)).toMatchObject({ activeSource: "environment", source: "environment", dotenvValue: null, restartRequired: false });
  expect(readFileSync(file, "utf8")).toBe(retained);
});

it("requires a fully ignored directory with no tracked descendants before writing", () => {
  const root = fixture();
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "ignore" });
  git("init", "-q");
  writeFileSync(join(root, ".gitignore"), "/.local-data/\n/partly/*.sqlite\n/apps/local/\n/.product/\n");
  const settings = new DataDirectorySettings({ root, env: {} });
  for (const path of [".", "unignored", "partly", ".git/private", ".product/generated", "apps/local"]) {
    expect(() => settings.setPath(path)).toThrow();
    expect(existsSync(join(root, ".env"))).toBe(false);
  }
  const privateDir = join(root, ".local-data", "tracked");
  mkdirSync(privateDir, { recursive: true });
  writeFileSync(join(privateDir, "fixture"), "example");
  git("add", "-f", "--", ".local-data/tracked/fixture");
  expect(() => validateDataDirectory(privateDir, root)).toThrow(/跟踪/);
  const linked = join(root, ".local-data", "linked");
  symlinkSync(join(root, "config"), linked, process.platform === "win32" ? "junction" : "dir");
  expect(() => validateDataDirectory(join(linked, "new"), root)).toThrow();
  const attachments = join(root, ".local-data", "alias", "agents", "fixture.agent", "attachments");
  mkdirSync(attachments, { recursive: true });
  linkSync(join(root, "config", "product.defaults.env"), join(attachments, "fixture.bin"));
  expect(() => settings.setPath(".local-data/alias")).toThrow(/链接/);
  expect(existsSync(join(root, ".env"))).toBe(false);
});

it("preserves another process's setting and releases the writer lock on process exit", async () => {
  const root = fixture();
  const settings = new DataDirectorySettings({ root, env: {} });
  const writer = spawn(process.execPath, ["-e", `
    const { DatabaseSync } = require('node:sqlite');
    const fs = require('node:fs'), path = require('node:path');
    const file = path.join(process.argv[1], '.env');
    const db = new DatabaseSync(file + '.settings-lock');
    db.exec('BEGIN EXCLUSIVE');
    process.stdout.write('ready');
    setTimeout(() => { fs.writeFileSync(file, 'SECOND_PRODUCT_DATA_DIR=private\\n'); process.exit(0); }, 200);
  `, root], { stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
  const completed = once(writer, "exit");
  try {
    await Promise.race([once(writer.stdout!, "data"), completed.then(() => { throw new Error("Fixture exited before taking its lock"); })]);
    settings.setPath(".local-data/concurrent");
    await completed;
    expect(readFileSync(join(root, ".env"), "utf8")).toContain("SECOND_PRODUCT_DATA_DIR=private");
    expect(settings.describe().dotenvValue).toBe(".local-data/concurrent");
  } finally { if (writer.exitCode === null) writer.kill(); }
});

it("authenticates the live settings route and opens the chosen host after restart", async () => {
  const root = fixture();
  const owner = "test-directory-owner";
  const url = "/api/admin/v1/system/data-directory";
  const runtime = createDefaultDaemonRuntime({ projectRoot: root, ownerMasterToken: owner });
  try {
    const app = createUnifiedDaemonHttpApp(runtime);
    expect((await app.request(url)).status).toBe(401);
    const headers = { authorization: "Bearer " + owner, "content-type": "application/json" };
    const body = JSON.stringify({ path: ".local-data/changed" });
    expect((await app.request(url + "?target_instance=sandbox:console", { method: "PATCH", headers, body })).status).toBe(403);
    expect((await app.request(url + "?target_instance=live", { method: "PATCH", headers, body })).status).toBe(200);
    expect(existsSync(join(root, ".local-data", "changed"))).toBe(false);
    expect(runtime.hostDir).toBe(join(root, ".local-data", "directory-test", "agents", "host"));
  } finally { await runtime.close(); }
  const reopened = createDefaultDaemonRuntime({ projectRoot: root, ownerMasterToken: owner });
  try {
    expect(reopened.hostDir).toBe(join(root, ".local-data", "changed", "agents", "host"));
    expect(reopened.pluginLoader.userPluginsDir).toBe(join(root, ".local-data", "changed", "user-plugins"));
  } finally { await reopened.close(); }
});

it("reopens private chat, attachment bytes and a vault secret from the same external data directory", async () => {
  const projectRoot = fixture();
  const data = mkdtempSync(join(tmpdir(), "private-data-test-"));
  roots.push(data);
  writeFileSync(join(projectRoot, ".env"), "DIRECTORY_TEST_DATA_DIR='" + data + "'\n");
  const firstFiles = readdirSync(projectRoot).sort();
  const archive = initializeInstanceDirectory(join(data, "agents", "fixture.agent"));
  const options = { projectRoot, ownerMasterToken: "local-test-owner" };
  const key = "example-private-fixture-only";
  const bytes = Buffer.from([0, 241, 16, 255, 43]);
  let keyId: string;
  let sourceId: string;
  const first = createDefaultDaemonRuntime(options);
  try {
    const { providerSources } = readHostInfrastructureConfig(first.hostDir);
    expect(providerSources.every(source => source.apiKeys.length === 0)).toBe(true);
    sourceId = providerSources[0]!.id;
    keyId = addSourceApiKey(first.hostDir, sourceId, key).keyEntry.id;
    first.storage.saveSessionRecord({
      session_id: "example-chat", title: "Example", channel_id: "local", audience_scope: "only_owner",
      parent_session_id: null, forked_from_checkpoint: null, head_checkpoint_id: null,
      created_at_ms: 1, updated_at_ms: 1, status: "active", preempted_goals_json: "[]"
    });
    first.storage.saveSessionCheckpointRecord({
      checkpoint_id: "example-turn", session_id: "example-chat", parent_checkpoint_id: null, turn_index: 1,
      state_rev: 1, created_at_ms: 1, user_text: "Example question", assistant_text: "Example response",
      rounds_json: "[]", provenance_json: null, taint_watermark: "trusted_owner", metadata_json: null
    });
    writeFileSync(join(archive.attachmentsPath, "fixture.bin"), bytes);
    expect(readFileSync(getHostInfrastructureFilePath(first.hostDir), "utf8")).not.toContain(key);
  } finally { await first.close(); }
  const second = createDefaultDaemonRuntime(options);
  try {
    expect(second.storage.getSessionCheckpointRecord("example-turn")).toMatchObject({
      user_text: "Example question", assistant_text: "Example response"
    });
    expect(readFileSync(join(new InstanceDirectoryLayout(second.instanceDir).attachmentsPath, "fixture.bin"))).toEqual(bytes);
    expect(readHostVaultKey(second.hostDir, sourceId, keyId)).toBe(key);
    expect(readdirSync(projectRoot).sort()).toEqual(firstFiles);
  } finally { await second.close(); }
});
