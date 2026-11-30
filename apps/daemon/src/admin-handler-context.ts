import { lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { StandardComputeRegion } from "@kernelbrand/cognition-core";
import type { AdminOperation, AdminRouteContext, AdminRouteHandler, AdminTelemetryFrame } from "@kernelbrand/gateway";
import type { CoordinatorStorageMutator, InstanceArchiveManager } from "@kernelbrand/storage";
import type { KernelBrandDaemonRuntime } from "./daemon-runtime.js";

export type Json = Record<string, unknown>;

export interface ScheduleAnchor {
  hour: number;
  energy: number;
}

export interface DaemonMutableState {
  rollbackInProgress?: boolean;
  virtualOffsetHours: number;
  debounceWindowMs: number;
  sandboxDebounceWindowMs: number;
  scheduleAnchors: ScheduleAnchor[];
  telemetryFrames: AdminTelemetryFrame[];
  sandboxForks: Map<string, CoordinatorStorageMutator>;
}

export type DaemonAdminHandler = (
  runtime: KernelBrandDaemonRuntime,
  ...args: Parameters<AdminRouteHandler>
) => ReturnType<AdminRouteHandler>;

export type DaemonAdminHandlers = Partial<Record<AdminOperation, DaemonAdminHandler>>;

export const REGIONS: StandardComputeRegion[] = [
  "W1_fast_dialogue",
  "W2_agency_planner",
  "W3_background_consolidation",
  "W4_multimodal",
  "L0_policy_guard"
];

export const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const bodyOf = (value: unknown): Json => (isRecord(value) ? value : {});

export const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

export const finite = (value: unknown, fallback: number): number =>
  Number.isFinite(Number(value)) ? Number(value) : fallback;

export const rows = (storage: CoordinatorStorageMutator, sql: string): Json[] =>
  storage.sqlite.prepare(sql).all() as unknown as Json[];

type AdminTarget = AdminRouteContext["target_instance"];

export function targetMode(target: AdminTarget): "live" | "sandbox" {
  return target === "live" ? "live" : "sandbox";
}

export function selected(runtime: KernelBrandDaemonRuntime, target: AdminTarget) {
  return runtime.selectTarget(targetMode(target));
}

export function selectKnowledgeTarget(runtime: KernelBrandDaemonRuntime, target: AdminTarget) {
  const backend = selected(runtime, target);
  const storage = target === "live" || target === "sandbox:console"
    ? backend.storage
    : runtime.mutableState.sandboxForks.get(target);
  return { storage, clock: backend.clock, coordinator: backend.coordinator };
}

export async function readRedactionLedgerCount(instanceDir: string): Promise<number> {
  try {
    const value: unknown = JSON.parse(await readFile(join(instanceDir, "state", "redaction_ledger.json"), "utf8"));
    return Array.isArray(value)
      ? value.length
      : isRecord(value) && Array.isArray(value.entries)
        ? value.entries.length
        : 0;
  } catch {
    return 0;
  }
}

export async function listRollbackSnapshots(manager: InstanceArchiveManager): Promise<string[]> {
  try {
    const entries = await readdir(manager.snapshotsDirectory, { withFileTypes: true });
    const candidates = entries.filter(
      (entry) => entry.isDirectory() && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(entry.name)
    );
    const verified = await Promise.all(
      candidates.map(async ({ name }) => {
        const stateDir = join(manager.snapshotsDirectory, name, "state");
        const state = await lstat(stateDir).catch(() => undefined);
        if (!state?.isDirectory()) return undefined;
        const file = await lstat(join(stateDir, "agent_core.sqlite")).catch(() => undefined);
        return file?.isFile() ? name : undefined;
      })
    );
    return verified.filter((name): name is string => name !== undefined).sort().reverse();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}
