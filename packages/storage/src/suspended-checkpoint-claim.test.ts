import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { CoordinatorStorageMutator } from "./index.js";

it("reclaims a dead process claim only for its durable decision and fences stale tokens", () => {
  const root = mkdtempSync(join(tmpdir(), "kernelbrand-suspended-claim-"));
  const db = join(root, "journal.sqlite");
  const previousProcess = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  expect(previousProcess.status).toBe(0);
  let storage = new CoordinatorStorageMutator(db);
  const original = JSON.stringify({ action: "answer_questions", answers: [{ id: "choice", selected: ["yes"] }] });
  try {
    storage.saveSuspendedTurnCheckpointJson("checkpoint", "run", "{}", 0);
    expect(storage.claimSuspendedTurnCheckpoint("checkpoint", original, "old-claim", previousProcess.pid)).toBe(true);
    storage.close();
    storage = new CoordinatorStorageMutator(db);
    expect(storage.claimSuspendedTurnCheckpoint("checkpoint", "different answer", "wrong-answer", process.pid)).toBe(false);
    expect(storage.claimSuspendedTurnCheckpoint("checkpoint", original, "new-claim", process.pid)).toBe(true);
    storage.releaseSuspendedTurnCheckpoint("checkpoint", "old-claim");
    expect(storage.claimSuspendedTurnCheckpoint("checkpoint", original, "concurrent-claim", process.pid)).toBe(false);
    expect(() => storage.saveSuspendedTurnResultJson("checkpoint", "old-claim", "{}")).toThrow("lost its storage claim");
    storage.saveSuspendedTurnResultJson("checkpoint", "new-claim", '{"stopReason":"finished"}');
    storage.releaseSuspendedTurnCheckpoint("checkpoint", "new-claim");
    expect(storage.claimSuspendedTurnCheckpoint("checkpoint", original, "next-claim", process.pid)).toBe(true);
    expect(storage.getSuspendedTurnResultJson("checkpoint")).toBe('{"stopReason":"finished"}');
  } finally {
    storage.close();
    rmSync(root, { recursive: true, force: true });
  }
});
