import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { workspaceEvidence } from "./file-mentions.js";

it("detects a changed mention digest and a replaced physical root at the same workspace path", async () => {
  const directory = mkdtempSync(join(tmpdir(), "kernelbrand-file-mention-identity-"));
  const rootPath = join(directory, "workspace");
  const filename = "evidence.md";
  mkdirSync(rootPath);
  const root = realpathSync(rootPath);
  const file = join(root, filename);
  const text = "authorized bytes\n";
  const signal = new AbortController().signal;
  try {
    writeFileSync(file, text);
    const original = workspaceEvidence(root);
    const [mention] = await original.mentions("@evidence.md", signal);
    const digest = { path: filename, sha256: mention!.version! };
    const baseline = await original.snapshot(signal);
    expect(original.isCurrent?.([digest])).toBe(true);
    writeFileSync(file, "modified bytes\n");
    expect(original.isCurrent?.([digest])).toBe(false);
    expect(original.isCurrent?.()).toBe(true);
    writeFileSync(file, text);
    expect(original.isCurrent?.([digest])).toBe(true);

    renameSync(root, join(directory, "old-workspace"));
    mkdirSync(root);
    writeFileSync(file, text);
    const replaced = workspaceEvidence(root);
    expect(replaced.rootId).toBe(original.rootId);
    expect(replaced.rootDigest).not.toBe(original.rootDigest);
    expect(original.isCurrent?.()).toBe(false);
    await expect(replaced.compare(baseline, signal)).rejects.toThrow("Workspace root changed");
  } finally { rmSync(directory, { recursive: true, force: true, maxRetries: 3 }); }
});
