import {
  interpolateCharacterNames,
  projectCharacterIdentitySegments,
  projectCharacterPostHistoryInstructions,
  type CharacterIdentitySegment
} from "./character.js";
import { selectLorebookEntries, type CharacterLorebookOptions, type LorebookActivation } from "./lorebook.js";

export interface CharacterDialogueExample {
  readonly id: string;
  readonly messages: readonly {
    readonly role: "user" | "assistant" | "reference";
    readonly text: string;
  }[];
}

export interface StudioStyleExemplar {
  readonly id: string;
  readonly user: string;
  readonly assistant: string;
}

export interface CharacterContextOptions extends CharacterLorebookOptions {
  readonly styleExemplars?: readonly StudioStyleExemplar[];
  readonly maxExampleTokens?: number;
  readonly maxPostHistoryTokens?: number;
}

export interface CharacterContext {
  readonly identitySegments: readonly CharacterIdentitySegment[];
  readonly lore: readonly LorebookActivation[];
  readonly examples: readonly CharacterDialogueExample[];
  readonly postHistoryInstructions: string;
}

/** Parse CC dialogue blocks and retain prose samples as reference data. */
export function parseCharacterDialogueExamples(example: string, displayName: string): CharacterDialogueExample[] {
  return example.split(/^[ \t]*<START>[ \t]*\r?$/gimu).flatMap((block, index) => {
    const text = block.trim();
    if (!text) return [];
    const seen: Array<{ role: "user" | "assistant" | "reference"; lines: string[] }> = [];
    const preamble: string[] = [];
    const normalizedName = displayName.trim().toLowerCase();
    for (const line of text.split(/\r\n|\n|\r/u)) {
      const marker = /^\s*(\{\{(?:user|char)\}\}|<(?:USER|BOT)>)(?:[ \t]*:)?[ \t]*(.*)$/iu.exec(line);
      const labelled = marker ? undefined : /^\s*([^:]{1,160}):[ \t]*(.*)$/u.exec(line);
      const speaker = (marker?.[1] ?? labelled?.[1])?.trim().toLowerCase();
      const role = speaker === "{{user}}" || speaker === "<user>" || speaker === "user" ? "user" :
        speaker === "{{char}}" || speaker === "<bot>" || speaker === normalizedName || speaker === "assistant" ? "assistant" :
        undefined;
      if (role) {
        if (preamble.length && !seen.length) seen.push({ role: "reference", lines: preamble });
        const previous = seen.at(-1);
        if (previous?.role === role) previous.lines.push(marker?.[2] ?? labelled?.[2] ?? "");
        else seen.push({ role, lines: [marker?.[2] ?? labelled?.[2] ?? ""] });
      } else {
        (seen.at(-1)?.lines ?? preamble).push(line);
      }
    }
    if (!seen.length) seen.push({ role: "reference", lines: preamble });
    const messages = seen.map(({ role, lines }) => ({ role, text: interpolateCharacterNames(lines.join("\n").trim(), displayName) }))
      .filter(message => Boolean(message.text));
    return messages.length ? [{ id: `card-example-${index}`, messages }] : [];
  });
}

function studioExamples(exemplars: readonly StudioStyleExemplar[]): CharacterDialogueExample[] {
  return exemplars.flatMap(({ id, user, assistant }) => {
    // Decorated distillation samples also include the opening line and are preview evidence.
    if (/^ex_distilled_\d+$/u.test(id) || !user.trim() || !assistant.trim()) return [];
    return [{ id: `studio-example-${id}`, messages: [{ role: "user", text: user }, { role: "assistant", text: assistant }] }];
  });
}

function fitExamples(examples: readonly CharacterDialogueExample[], tokens: number): CharacterDialogueExample[] {
  let remaining = Math.max(0, Math.floor(tokens * 2.5));
  const fitted: CharacterDialogueExample[] = [];
  for (const example of examples) {
    const cost = example.messages.reduce((total, { text, role }) => total + [...text].length + role.length + 2, 0);
    if (remaining < cost) continue;
    fitted.push(example);
    remaining -= cost;
  }
  return fitted;
}

/** Project the current asset into independently positioned model context. */
export function projectCharacterContext(options: CharacterContextOptions): CharacterContext {
  const { card } = options;
  const identitySegments = card ? projectCharacterIdentitySegments(card) : [];
  const lore = selectLorebookEntries(options, identitySegments);
  const examples = [
    ...parseCharacterDialogueExamples(card?.data.mes_example ?? "", card?.data.name ?? ""),
    ...studioExamples(options.styleExemplars ?? [])
  ];
  const postHistory = card ? interpolateCharacterNames(
    projectCharacterPostHistoryInstructions(card).replace(/\{\{original\}\}/giu, "").trim(),
    card.data.name
  ) : "";
  const postHistoryInstructions = options.maxPostHistoryTokens === undefined ? postHistory :
    [...postHistory].slice(0, Math.max(0, Math.floor(options.maxPostHistoryTokens * 2.5))).join("");
  return {
    identitySegments,
    lore,
    examples: options.maxExampleTokens === undefined ? examples : fitExamples(examples, options.maxExampleTokens),
    postHistoryInstructions
  };
}
