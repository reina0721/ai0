import { describe, it, expect } from "vitest";
import { CharacterLibrary, parseCharacterCardV3, patchCharacterCard } from "@kernelbrand/character-card";

describe("CharacterLibrary", () => {
  it("keeps stable IDs across renames and isolates collections and returned snapshots", () => {
    const library = new CharacterLibrary();
    const other = new CharacterLibrary();
    const source = parseCharacterCardV3({ name: "Guide", extensions: { voice: { pitch: 2 } } });
    const saved = library.save("b", source);
    library.save("a", source);
    other.save("b", source);
    saved.data.extensions.voice = null;
    source.data.name = "Outside";
    const record = library.get("b")!;
    expect(record.data.extensions.voice).toEqual({ pitch: 2 });
    library.save("b", patchCharacterCard(record, { data: { name: "Archivist" } }));
    expect(library.list().map(({ cardId, card }) => [cardId, card.data.name])).toEqual([["a", "Guide"], ["b", "Archivist"]]);
    expect(other.get("b")?.data.name).toBe("Guide");
    expect(library.delete("a")).toBe(true);
    expect(library.delete("a")).toBe(false);
  });

  it("validates before replacing the stored card and rejects empty IDs", () => {
    const library = new CharacterLibrary();
    const card = parseCharacterCardV3({name: "Guide"});
    library.save("id", card);
    card.data.name = "";
    expect(() => library.save("id", card)).toThrow();
    expect(library.get("id")?.data.name).toBe("Guide");
    expect(() => library.delete(" ")).toThrow(/ID/);
  });
});
