import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { CharacterCardV3Schema, exportCurrentCharacterCard } from "@ai0/sdk/character-card";
import {
  readConsoleStudioConfig,
  setStudioCharacterCard,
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

export function prepareStudioConfigPatch(
  current: InstanceConsoleStudioConfig,
  patch: Record<string, unknown>
): InstanceConsoleStudioConfig {
  const studioPatch = patch.agentStudio;
  if (!studioPatch || typeof studioPatch !== "object" || Array.isArray(studioPatch)) return deepMerge(current, patch);
  // A new card replaces the former role's entire asset. Legacy clients may echo the unchanged card
  // with an edit to the aggregate prompt in the same request.
  const { currentCharacterCard, ...settings } = studioPatch as Record<string, unknown>;
  const merged = deepMerge(current, { ...patch, agentStudio: settings });
  const previous = current.agentStudio;
  if (currentCharacterCard !== undefined && !isDeepStrictEqual(currentCharacterCard, previous.currentCharacterCard)) {
    setStudioCharacterCard(merged, CharacterCardV3Schema.parse(currentCharacterCard));
  } else if (previous.currentCharacterCard && (merged.agentStudio.displayName !== previous.displayName ||
      merged.agentStudio.coreSystemPrompt !== previous.coreSystemPrompt)) {
    setStudioCharacterCard(merged, exportCurrentCharacterCard(previous.currentCharacterCard, merged.agentStudio));
  }
  return merged;
}

export function updateStudioConfig(
  runtime: Ai0DaemonRuntime,
  patch: Record<string, unknown>
): InstanceConsoleStudioConfig {
  const current = readConsoleStudioConfig(runtime.instanceDir);
  const saved = writeConsoleStudioConfig(runtime.instanceDir, prepareStudioConfigPatch(current, patch));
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
