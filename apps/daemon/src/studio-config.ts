import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  readConsoleStudioConfig,
  writeConsoleStudioConfig,
  type InstanceConsoleStudioConfig
} from "@ai0/storage";
import type { Ai0DaemonRuntime } from "./index.js";

function deepMerge<T extends Record<string, unknown>>(base: T, patch: Record<string, unknown>): T {
  const result: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      result[key] !== null &&
      typeof result[key] === "object" &&
      !Array.isArray(result[key])
    ) {
      result[key] = deepMerge(result[key] as Record<string, unknown>, value as Record<string, unknown>);
    } else if (value !== undefined) {
      result[key] = value;
    }
  }
  return result as T;
}

export function updateStudioConfig(
  runtime: Ai0DaemonRuntime,
  patch: Record<string, unknown>
): InstanceConsoleStudioConfig {
  const current = readConsoleStudioConfig(runtime.instanceDir);
  const merged = deepMerge(current, patch);
  const saved = writeConsoleStudioConfig(runtime.instanceDir, merged);
  runtime.mutableState.scheduleAnchors = saved.agentStudio.scheduleAnchors.map((a) => ({
    hour: a.hour,
    energy: a.energy
  }));
  const primaryPlatform = saved.platforms.find((p) => p.enabled) ?? saved.platforms[0];
  if (primaryPlatform) runtime.mutableState.debounceWindowMs = primaryPlatform.debounceMs;

  try {
    const identityPath = join(runtime.instanceDir, "identity.yaml");
    if (saved.agentStudio.displayName !== current.agentStudio.displayName && existsSync(identityPath)) {
      const identityObj = JSON.parse(readFileSync(identityPath, "utf8")) as Record<string, unknown>;
      identityObj.display_name = saved.agentStudio.displayName;
      writeFileSync(identityPath, `${JSON.stringify(identityObj, null, 2)}\n`, "utf8");
    }
  } catch {
    // Keep identity.yaml untouched if custom format
  }

  runtime.adminServer.broadcastTelemetry(
    "[SYS]",
    { action: "studio_config_saved", displayName: saved.agentStudio.displayName, primaryRole: saved.agentStudio.primaryRole },
    "live"
  );
  return saved;
}
