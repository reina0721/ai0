import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const source = fileURLToPath(new URL("../", import.meta.url));

test("ordinary adds exclude private data, and the installed hook rejects a forced add", (t) => {
  const root = mkdtempSync(join(tmpdir(), "private-index-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const env = { ...process.env, PRODUCT_NAME: "Test Product", PRODUCT_ID: "index-test" };
  delete env.INDEX_TEST_DATA_DIR;
  const runGit = (...args) => execFileSync("git", ["-C", root, ...args], { env, encoding: "utf8" });
  const addFile = (file, contents) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), contents);
  };
  runGit("init", "-q");
  runGit("config", "--local", "user.name", "Test");
  runGit("config", "--local", "user.email", "test@example.invalid");
  for (const file of [".gitignore", ".githooks/pre-commit", "config/product.defaults.env",
    "scripts/install-data-hook.mjs", "scripts/check-private-data.mjs", "scripts/product-config.mjs"]) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    copyFileSync(join(source, file), join(root, file));
  }
  execFileSync(process.execPath, ["scripts/install-data-hook.mjs"], { cwd: root, env });
  addFile(".git/info/exclude", "/custom-private/\n");
  addFile(".env", "INDEX_TEST_DATA_DIR=./custom-private\n");
  for (const directory of [".local-data/index-test", "custom-private"]) {
    for (const file of ["agents/host/vault/provider_keys.json", "agents/test.agent/attachments/photo",
      "agents/test.agent/state/agent_core.sqlite", "arbitrary-extension.data"]) {
      addFile(directory + "/" + file, "private-test-marker");
    }
  }
  runGit("add", "-A");
  assert.doesNotMatch(runGit("ls-files"), /custom-private|\.local-data|^\.env$/m);
  runGit("commit", "-qm", "Clean fixture");
  for (const path of [".local-data/index-test/agents/host/vault/provider_keys.json",
    "custom-private/agents/test.agent/attachments/photo", "custom-private/arbitrary-extension.data"]) {
    runGit("add", "-f", "--", path);
    const commit = spawnSync("git", ["-C", root, "commit", "-qm", "Rejected"], { encoding: "utf8", env });
    assert.notEqual(commit.status, 0);
    assert.ok(commit.stderr.includes(path), commit.stderr);
    assert.ok(!commit.stderr.includes("private-test-marker"));
    runGit("reset", "-q", "HEAD", "--", path);
  }
});
