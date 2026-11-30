import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";

const root = fileURLToPath(new URL("../", import.meta.url));
const git = (...args) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
const top = git("rev-parse", "--show-toplevel");
if (top.status === 0 && resolve(top.stdout.trim()) === resolve(root) && existsSync(join(root, ".githooks/pre-commit"))) {
  const configured = git("config", "--get", "core.hooksPath").stdout.trim();
  const hooksDir = git("rev-parse", "--git-path", "hooks").stdout.trim();
  const hook = resolve(root, hooksDir, "pre-commit");
  const script = readFileSync(join(root, ".githooks/pre-commit"), "utf8").replaceAll("\r\n", "\n");
  if (configured || (existsSync(hook) && readFileSync(hook, "utf8") !== script)) {
    console.warn("Existing Git hooks are in use. Add 'node scripts/check-private-data.mjs' to your pre-commit hook.");
  } else {
    mkdirSync(resolve(root, hooksDir), { recursive: true });
    if (!existsSync(hook)) writeFileSync(hook, script, { flag: "wx", mode: 0o755 });
    chmodSync(hook, 0o755);
  }
}
