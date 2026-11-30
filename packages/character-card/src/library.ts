import { CharacterCardV3Schema, type CharacterCardV3 } from "@kernelbrand/protocol/character-card";

/** An adapter operates on one collection. Writes replace a complete card under its stable ID. */
export interface CharacterCardStore {
  ids(): string[];
  read(cardId: string): CharacterCardV3 | undefined;
  write(cardId: string, card: CharacterCardV3): void;
  remove(cardId: string): boolean;
}

function inMemoryStore(): CharacterCardStore {
  const cards = new Map<string, CharacterCardV3>();
  return {
    ids: () => [...cards.keys()],
    read: id => cards.get(id),
    write: (id, card) => { cards.set(id, card); },
    remove: id => cards.delete(id)
  };
}

function checkedId(id: string) {
  if (typeof id !== "string" || !id.trim()) throw new TypeError("A character card ID is required");
  return id;
}

/** Manage a personal or host collection independently of the current session and selected character. */
export class CharacterLibrary {
  constructor(private readonly store: CharacterCardStore = inMemoryStore()) {}

  get(cardId: string): CharacterCardV3 | undefined {
    const card = this.store.read(checkedId(cardId));
    return card === undefined ? undefined : structuredClone(card);
  }

  list(): { cardId: string; card: CharacterCardV3 }[] {
    return this.store.ids().slice().sort().flatMap(cardId => {
      const card = this.get(cardId);
      return card === undefined ? [] : [{ cardId, card }];
    });
  }

  save(cardId: string, card: CharacterCardV3): CharacterCardV3 {
    checkedId(cardId);
    const snapshot = CharacterCardV3Schema.parse(structuredClone(card));
    this.store.write(cardId, snapshot);
    return structuredClone(snapshot);
  }

  delete(cardId: string): boolean {
    return this.store.remove(checkedId(cardId));
  }
}
