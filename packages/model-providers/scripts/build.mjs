import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const packageRoot = new URL("../", import.meta.url);
// Remove output from modules that have been renamed or deleted.
rmSync(new URL("dist/", packageRoot), { recursive: true, force: true });
execFileSync(process.execPath, [createRequire(import.meta.url).resolve("typescript/bin/tsc"), "-p", "tsconfig.build.json"], {
  cwd: fileURLToPath(packageRoot), stdio: "inherit"
});
