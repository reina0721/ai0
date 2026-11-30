import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import type { SandboxClockSnapshot, VirtualClock } from "@kernelbrand/cognition-core";
import { readInstanceArchiveConfig, type CoordinatorStorageMutator } from "@kernelbrand/storage";
import { z } from "zod";

const clockKey = "sandbox.virtual-clock.v1";
const ClockSnapshotSchema = z.object({
  virtualTsMs: z.number().finite(),
  hibernationIntervals: z.array(z.object({
    start_ts_ms: z.number().finite(),
    end_ts_ms: z.number().finite(),
    gap_ms: z.number().finite().nonnegative()
  }))
});

/** Sandbox state is keyed to the selected archive and kept outside live snapshots. */
export function sandboxDatabasePath(hostDir: string, instanceDir: string): string {
  const { instance_id, created_at } = readInstanceArchiveConfig(instanceDir).manifest;
  const key = createHash("sha256")
    .update(JSON.stringify([realpathSync.native(instanceDir), instance_id, created_at]))
    .digest("hex");
  return join(hostDir, "sandboxes", key, "agent_core.sqlite");
}

export function loadSandboxClock(storage: CoordinatorStorageMutator, initialVirtualTsMs: number): SandboxClockSnapshot {
  const payload = storage.sqlite.prepare("SELECT meta_value FROM kernel_runtime_meta WHERE meta_key = ?").get(clockKey);
  if (typeof payload?.meta_value === "string") {
    return ClockSnapshotSchema.parse(JSON.parse(payload.meta_value));
  }
  return { virtualTsMs: initialVirtualTsMs, hibernationIntervals: [] };
}

export function advanceSandboxClock(
  clock: VirtualClock,
  storage: CoordinatorStorageMutator,
  duration: number,
  mode: "active_unattended" | "hibernation"
): number {
  const previous = { virtualTsMs: clock.nowMs(), hibernationIntervals: clock.getHibernationIntervals() };
  const virtualTsMs = clock.advanceBy(duration, mode);
  try {
    if (!Number.isFinite(virtualTsMs)) throw new RangeError("Sandbox clock exceeds its finite range");
    storage.sqlite.prepare(`
      INSERT INTO kernel_runtime_meta (meta_key, meta_value) VALUES (?, ?)
      ON CONFLICT(meta_key) DO UPDATE SET meta_value = excluded.meta_value
    `).run(clockKey, JSON.stringify({ virtualTsMs, hibernationIntervals: clock.getHibernationIntervals() }));
  } catch (error) {
    clock.restoreSandboxTimeline(previous);
    throw error;
  }
  return virtualTsMs;
}
