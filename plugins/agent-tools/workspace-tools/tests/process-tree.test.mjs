import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { spawnTerminalProcess } from "../dist/terminal-process.js";

test("closing the host pipe runner stops an active grandchild", { timeout: 15_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "kernelbrand-process-tree-"));
  const path = join(root, "heartbeat");
  const heartbeat = `
    const fs = require("node:fs");
    setInterval(() => fs.appendFileSync(process.argv[1], "."), 25);
  `;
  const parent = `
    require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(heartbeat)}, process.argv[1]], {stdio: "ignore"});
    setInterval(() => {}, 1000);
  `;
  let runner;
  try {
    runner = await spawnTerminalProcess({
      file: process.execPath, args: ["-e", parent, path], cwd: root, env: process.env,
      mode: "pipe", columns: 80, rows: 24, output() {}, exit() {}
    });
    const size = async () => (await stat(path).catch(() => undefined))?.size ?? 0;
    const start = Date.now();
    while (await size() < 3 && Date.now() - start < 5_000) await delay(20);
    assert.ok(await size() >= 3, "grandchild produced a heartbeat before termination");
    await runner.close();
    const stopped = await size();
    await delay(300);
    assert.equal(await size(), stopped, "grandchild stopped when the runner reaped its process tree");
  } finally {
    await runner?.close();
    await rm(root, { recursive: true, force: true });
  }
});
