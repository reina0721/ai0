import { createHash } from "node:crypto";
import { decodeExtensionAsset, extensionAssetCodecFacet, type ExtensionCoreHost } from "@ai0/sdk";
import {
  distillSillyTavernCard,
  fromDistilledSillyTavernCardV1,
  toDistilledSillyTavernCardV1,
  type CharacterCardInput
} from "@ai0/sdk/character-card";

const DEFAULT_CARD_FORMAT = "sillytavern.card";
const DISTILLED_CARD_TARGET = "ai0.distilled-card.v1";

export async function decodeProfileCard(
  host: ExtensionCoreHost,
  raw: unknown,
  format = DEFAULT_CARD_FORMAT,
  provider?: string
) {
  const usePackageCodec = provider === undefined && format === DEFAULT_CARD_FORMAT &&
    !host.listFacets(extensionAssetCodecFacet).some(({ implementation }) =>
      implementation.format === format && implementation.target === DISTILLED_CARD_TARGET);
  const result = usePackageCodec
    ? distillSillyTavernCard(raw as CharacterCardInput)
    : fromDistilledSillyTavernCardV1(await decodeExtensionAsset(host, format, DISTILLED_CARD_TARGET, raw, provider));
  return { ...result, distilled: toDistilledSillyTavernCardV1(result) };
}

export async function decodeLorebookSimulation(
  host: ExtensionCoreHost,
  entries: unknown[],
  utterance: string
): Promise<unknown[]> {
  const result = await decodeExtensionAsset(host, "ai0.lorebook.simulation", "ai0.lorebook.activated.v1", { entries, utterance });
  return Array.isArray(result) ? result : [];
}

const FORBIDDEN =
  /^(agent_core\.sqlite|event_log|memories|turn_decision_traces|redaction_ledger|attachments|private_memories|vault[_-]?secrets?)$|api[_-]?(key|token)|owner[_-]?master[_-]?token/i;

function scrub(value: unknown, path: string, excluded: string[]): unknown {
  if (Array.isArray(value)) return value.map((v, i) => scrub(v, `${path}[${i}]`, excluded));
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const next = path ? `${path}.${key}` : key;
    if (FORBIDDEN.test(key)) {
      excluded.push(next);
      continue;
    }
    out[key] = scrub((value as Record<string, unknown>)[key], next, excluded);
  }
  return out;
}

function stableJson(value: unknown): string {
  return JSON.stringify(value) ?? "null";
}

export function bundlePrivacyScrubbedCreatorAsset(input: unknown): {
  filename: string;
  sha256: string;
  excluded_keys: string[];
  payload: unknown;
} {
  const excluded: string[] = [];
  const payload = scrub(input, "", excluded);
  return {
    filename: "creator-asset.ai0pack",
    sha256: createHash("sha256").update(stableJson(payload), "utf8").digest("hex"),
    excluded_keys: excluded.sort(),
    payload
  };
}
