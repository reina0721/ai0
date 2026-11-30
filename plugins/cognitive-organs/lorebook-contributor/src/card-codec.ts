import type { SdkCognitionContextContributor } from "@ai0/sdk";
import {
  distillSillyTavernCard as distillCharacterCard,
  toDistilledSillyTavernCardV1,
  type CharacterCardInput,
  type DistilledSillyTavernCardV1
} from "@ai0/sdk/character-card";

export type DistilledSillyTavernCard = DistilledSillyTavernCardV1;

export function distillSillyTavernCard(rawCard: CharacterCardInput): DistilledSillyTavernCard {
  return toDistilledSillyTavernCardV1(distillCharacterCard(rawCard));
}

export interface LorebookSimEntry {
  id: string;
  keys?: string[];
  key?: string[];
  secondary_keys?: string[];
  content: string;
  priority?: number;
  enabled?: boolean;
  recursive_depth?: number;
}

export interface ActivatedLoreEntry {
  id: string;
  matched_key: string;
  depth: number;
  priority: number;
  content: string;
}

export class LorebookMatcher {
  private readonly entries: readonly LorebookSimEntry[];
  private readonly maxDepth: number;

  constructor(entries: readonly LorebookSimEntry[], options: { maxDepth?: number } = {}) {
    this.entries = [...entries];
    this.maxDepth = Math.max(0, options.maxDepth ?? 3);
  }

  match(utterance: string): ActivatedLoreEntry[] {
    const activeEntries = this.entries
      .filter((e) => e.enabled !== false && Boolean(e.content?.trim()))
      .sort((a, b) => (b.priority ?? 50) - (a.priority ?? 50));

    const activated: ActivatedLoreEntry[] = [];
    const visited = new Set<string>();
    let frontierText = utterance.toLowerCase();

    for (let depth = 0; depth <= this.maxDepth; depth += 1) {
      const newlyTriggered: string[] = [];
      for (const entry of activeEntries) {
        const entryId = entry.id;
        if (visited.has(entryId)) continue;
        if (depth > (entry.recursive_depth ?? this.maxDepth)) continue;
        const primaryKeys = (entry.keys ?? entry.key ?? []).filter(Boolean);
        const hitKey = primaryKeys.find((k) => frontierText.includes(k.toLowerCase()));
        if (!hitKey) continue;
        const secondaryOk = (entry.secondary_keys ?? []).every((sk) =>
          frontierText.includes(sk.toLowerCase())
        );
        if (!secondaryOk) continue;

        visited.add(entryId);
        activated.push({
          id: entryId,
          matched_key: hitKey,
          depth,
          priority: entry.priority ?? 50,
          content: entry.content
        });
        newlyTriggered.push(entry.content.toLowerCase());
      }
      if (newlyTriggered.length === 0) break;
      frontierText = newlyTriggered.join("\n");
    }

    return activated;
  }

  toContextContributor(options: { slotId?: string; priority?: number } = {}): SdkCognitionContextContributor {
    const slotId = options.slotId ?? "slot.lorebook_triggered";
    return {
      priority: options.priority ?? 10,
      contributeToBlackboard: (snapshot: Readonly<Record<string, unknown>>, maxTokens: number) => {
        const working = snapshot.D1_WORKING_TURN as { recent_turns?: { role: string; text: string }[] } | undefined;
        const lastUserTurn = [...(working?.recent_turns ?? [])]
          .reverse()
          .find((turn) => turn.role === "user");
        if (!lastUserTurn?.text || maxTokens <= 0) return null;
        const hits = this.match(lastUserTurn.text);
        if (hits.length === 0) return null;
        const charBudget = Math.max(1, Math.floor(maxTokens * 2.5));
        const text = hits.map((hit) => hit.content).join("\n").slice(0, charBudget);
        return text ? { slot_id: slotId, text } : null;
      }
    };
  }
}

export function simulateLorebookActivation(
  entries: readonly LorebookSimEntry[],
  utterance: string,
  maxDepth = 3
): ActivatedLoreEntry[] {
  return new LorebookMatcher(entries, { maxDepth }).match(utterance);
}
