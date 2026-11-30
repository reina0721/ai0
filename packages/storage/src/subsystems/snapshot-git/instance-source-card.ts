import { existsSync, readFileSync } from "node:fs";
import { blueprintToCharacterCardV3, sanitizeAgentBlueprint, sanitizeCharacterCardV3 } from "@kernelbrand/character-card";
import { parseAgentBlueprint, parseCharacterCardV3 } from "@kernelbrand/character-card/node";
import type { InstanceDirectoryLayout } from "./instance-directory.js";

export function readRawSourceBlueprint(layout: InstanceDirectoryLayout) {
  if (!existsSync(layout.blueprintPath)) return undefined;
  return parseAgentBlueprint(readFileSync(layout.blueprintPath));
}

export function readRawSourceCard(layout: InstanceDirectoryLayout) {
  if (!existsSync(layout.characterCardPath)) return undefined;
  return parseCharacterCardV3(readFileSync(layout.characterCardPath));
}

export function readInstanceSourceBlueprint(layout: InstanceDirectoryLayout) {
  const raw = readRawSourceBlueprint(layout);
  return raw && sanitizeAgentBlueprint(raw).blueprint;
}

export function readStoredSourceCard(layout: InstanceDirectoryLayout) {
  const raw = readRawSourceCard(layout);
  if (raw) return sanitizeCharacterCardV3(raw).card;
  const blueprint = readInstanceSourceBlueprint(layout);
  return blueprint && sanitizeCharacterCardV3(blueprintToCharacterCardV3(blueprint)).card;
}
