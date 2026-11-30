import type { SdkCognitionContextContributor } from "@kernelbrand/sdk";
import {
  distillSillyTavernCard as distillCharacterCard,
  simulateLorebookEntries,
  toDistilledSillyTavernCardV1,
  type CharacterCardInput,
  type DistilledSillyTavernCardV1
} from "@kernelbrand/sdk/character-card";

export type DistilledSillyTavernCard = DistilledSillyTavernCardV1;

export function distillSillyTavernCard(rawCard: CharacterCardInput): DistilledSillyTavernCard {
  return toDistilledSillyTavernCardV1(distillCharacterCard(rawCard));
}

export interface LorebookSimEntry {
  id?: string;
  entry_id?: string;
  keys?: string[];
  key?: string[];
  secondary_keys?: string[];
  content: string;
  priority?: number;
  enabled?: boolean;
  recursive_depth?: number;
  max_token_budget?: number;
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

  match(utterance: string, maxLoreTokens?: number): ActivatedLoreEntry[] {
    return simulateLorebookEntries(this.entries, utterance, this.maxDepth, maxLoreTokens);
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
        const hits = this.match(lastUserTurn.text, maxTokens);
        if (hits.length === 0) return null;
        const text = hits.map((hit) => hit.content).join("\n");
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
  return simulateLorebookEntries(entries, utterance, maxDepth);
}
