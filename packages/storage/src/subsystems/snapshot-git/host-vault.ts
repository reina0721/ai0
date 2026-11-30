import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { type ProviderSource } from "@kernelbrand/protocol";
import { atomicWriteJson } from "./atomic-file.js";

export function getHostVaultFilePath(hostDirPath: string): string {
  return join(resolve(hostDirPath), "vault", "provider_keys.json");
}

export function maskSecretValue(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.includes("••")) return trimmed;
  return trimmed.length > 8 ? `${trimmed.slice(0, 4)}••••••${trimmed.slice(-4)}` : "••••••";
}

export function isPlaceholderSecret(value: string): boolean {
  const trimmed = value.trim();
  return (
    !trimmed ||
    trimmed.includes("••") ||
    ["local-no-key", "builtin-local", "local-tts-token", "local-stt"].includes(trimmed)
  );
}

/** Parses `$ENV_VAR` or `${ENV_VAR}` syntax without touching plaintext API keys. */
export function parseEnvVarReference(raw: string): string | undefined {
  const trimmed = raw.trim();
  const match = /^\$(?:\{([A-Z_][A-Z0-9_]*)\}|([A-Z_][A-Z0-9_]*))$/u.exec(trimmed);
  return match ? (match[1] ?? match[2]) : undefined;
}

const VaultStoreSchema = z.record(z.record(z.string()));
type VaultStoreFile = z.infer<typeof VaultStoreSchema>;

function readRawVaultFile(hostDirPath: string): VaultStoreFile {
  const vaultPath = getHostVaultFilePath(hostDirPath);
  if (!existsSync(vaultPath)) return {};
  return VaultStoreSchema.parse(JSON.parse(readFileSync(vaultPath, "utf8")));
}

function writeRawVaultFile(hostDirPath: string, store: VaultStoreFile): void {
  atomicWriteJson(getHostVaultFilePath(hostDirPath), store);
}

export function saveHostVaultKey(
  hostDirPath: string,
  sourceId: string,
  rawKey: string,
  keyEntryId: string
): string | undefined {
  const trimmed = rawKey.trim();
  if (isPlaceholderSecret(trimmed)) return undefined;
  const store = readRawVaultFile(hostDirPath);
  const bucket = { ...store[sourceId] };
  bucket[keyEntryId] = trimmed;
  store[sourceId] = bucket;
  writeRawVaultFile(hostDirPath, store);
  return maskSecretValue(trimmed);
}

export function readHostVaultKey(
  hostDirPath: string,
  sourceId: string,
  keyEntryId: string
): string | undefined {
  const store = readRawVaultFile(hostDirPath);
  return store[sourceId]?.[keyEntryId]?.trim() || undefined;
}

export function deleteHostVaultKey(
  hostDirPath: string,
  sourceId: string,
  keyEntryId?: string
): void {
  const store = readRawVaultFile(hostDirPath);
  const entry = store[sourceId];
  if (!entry) return;
  if (!keyEntryId) {
    delete store[sourceId];
  } else {
    const next = { ...entry };
    delete next[keyEntryId];
    if (Object.keys(next).length === 0) {
      delete store[sourceId];
    } else {
      store[sourceId] = next;
    }
  }
  writeRawVaultFile(hostDirPath, store);
}

/**
 * Resolves all enabled effective API keys for a ProviderSource at runtime:
 * - `vault_secret`: loaded from host/vault/provider_keys.json
 * - `env_var`: resolved dynamically from process.env (never persisted to disk)
 */
export function resolveEffectiveSourceApiKeys(
  hostDirPath: string,
  source: ProviderSource,
  env: Readonly<Record<string, string | undefined>> = process.env
): string[] {
  const resolved: string[] = [];
  for (const keyEntry of source.apiKeys) {
    if (!keyEntry.enabled) continue;
    if (keyEntry.kind === "env_var") {
      const value = keyEntry.envVarName && env[keyEntry.envVarName]?.trim();
      if (value) resolved.push(value);
      continue;
    }
    const secret = readHostVaultKey(hostDirPath, source.id, keyEntry.id);
    if (secret) resolved.push(secret);
  }
  return resolved;
}
