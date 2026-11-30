import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The CLI and daemon must share a journal across process restarts in the same test run.
export default function setupWorkspaceState() {
  const original = process.env.KERNELBRAND_WORKSPACE_STATE_DIR;
  const directory = mkdtempSync(join(tmpdir(), "kernelbrand-test-workspace-state-"));
  process.env.KERNELBRAND_WORKSPACE_STATE_DIR = directory;
  return () => {
    if (original === undefined) delete process.env.KERNELBRAND_WORKSPACE_STATE_DIR;
    else process.env.KERNELBRAND_WORKSPACE_STATE_DIR = original;
    rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
  };
}
