import type { CharacterIdentitySegment } from "./character.js";

export type LorebookPosition = "before_char" | "after_char" | "before_desc" | "after_desc" | "personality" | "scenario" | { depth: number };
export type LorebookRole = "user" | "assistant" | "system";
export type CharacterPromptField = "system_prompt" | "post_history_instructions";

interface LorebookDecorators {
  readonly position?: LorebookPosition;
  readonly role?: LorebookRole;
  readonly scanDepth?: number;
  readonly activateOnlyAfter?: number;
  readonly activateOnlyEvery?: number;
  readonly keepAfterMatch: boolean;
  readonly stopAfterMatch: boolean;
  readonly greetingIndex?: number;
  readonly userIcon?: string;
  readonly ignoreOnMaxContext: boolean;
  readonly additionalKeys: readonly (readonly string[])[];
  readonly excludeKeys: readonly string[];
  readonly activate: boolean;
  readonly dontActivate: boolean;
  readonly disablesCharacterPrompt?: CharacterPromptField;
}

interface LineDecorator {
  readonly name: string;
  readonly value: string;
}

function parseNonNegative(value: string): number | undefined {
  if (!/^\d+$/u.test(value)) return;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : undefined;
}

function splitKeys(value: string): string[] {
  return value.split(",").map(key => key.trim()).filter(Boolean);
}

function positionFor(value: string, sections: ReadonlySet<CharacterIdentitySegment["id"]>): LorebookPosition | undefined {
  if (value === "before_char" || value === "after_char") return value;
  if ((value === "before_desc" || value === "after_desc") && sections.has("description")) return value;
  if ((value === "personality" || value === "scenario") && sections.has(value)) return value;
}

export function parseLorebookDecorators(content: string, options: {
  readonly sections: readonly CharacterIdentitySegment[];
  readonly messageCount: number;
  readonly greetingIndex?: number;
  readonly userIcon?: string;
  readonly regex: boolean;
}): { readonly text: string; readonly rules: LorebookDecorators } {
  const chains: LineDecorator[][] = [];
  const body: string[] = [];
  const sections = new Set(options.sections.map(section => section.id));
  let chain: LineDecorator[] | undefined;
  for (const line of content.split(/\r\n|\n|\r/u)) {
    const directive = /^\s*(@{2,3})([a-z_]+)(?:\s+(.*))?\s*$/iu.exec(line);
    if (!directive) {
      body.push(line);
      chain = undefined;
      continue;
    }
    const value = { name: directive[2]!.toLowerCase(), value: (directive[3] ?? "").trim() };
    if (directive[1] === "@@") {
      chain = [value];
      chains.push(chain);
    } else if (chain && chain.length < 9) {
      chain.push(value);
    }
  }
  let position: LorebookPosition | undefined;
  let depth: number | undefined;
  let reverseDepth: number | undefined;
  let role: LorebookRole | undefined;
  let disablesCharacterPrompt: CharacterPromptField | undefined;
  const flags = new Set<string>();
  const numbers = new Map<string, number>();
  const additionalKeys: string[][] = [];
  let excludeKeys: string[] = [];
  let userIcon: string | undefined;
  const used = new Set<string>();
  const accept = ({ name, value }: LineDecorator): boolean => {
    if (used.has(name) && name !== "additional_keys") return false;
    switch (name) {
      case "activate":
      case "dont_activate":
      case "keep_activate_after_match":
      case "dont_activate_after_match":
      case "ignore_on_max_context":
        if (value !== "") return false;
        flags.add(name);
        break;
      case "scan_depth":
      case "activate_only_after":
      case "activate_only_every":
      case "is_greeting": {
        if (name === "is_greeting" && options.greetingIndex === undefined) return false;
        const parsed = parseNonNegative(value);
        if (parsed === undefined || (name === "activate_only_every" && parsed === 0)) return false;
        numbers.set(name, parsed);
        break;
      }
      case "depth":
      case "reverse_depth": {
        const parsed = /^-?\d+$/u.test(value) ? Number(value) : NaN;
        if (!Number.isSafeInteger(parsed)) return false;
        if (name === "depth") depth = Math.max(0, parsed);
        else reverseDepth = parsed;
        break;
      }
      case "position":
        position = positionFor(value, sections);
        if (position === undefined) return false;
        break;
      case "role":
        if (value !== "user" && value !== "assistant" && value !== "system") return false;
        role = value;
        break;
      case "disable_ui_prompt":
        if (value !== "system_prompt" && value !== "post_history_instructions") return false;
        disablesCharacterPrompt = value;
        break;
      case "additional_keys": {
        const keys = splitKeys(value);
        if (!keys.length) return false;
        additionalKeys.push(keys);
        break;
      }
      case "exclude_keys":
        if (options.regex) return false;
        excludeKeys = splitKeys(value);
        if (!excludeKeys.length) return false;
        break;
      case "is_user_icon":
        if (!value || options.userIcon === undefined) return false;
        userIcon = value;
        break;
      default:
        // Token-relative instruct decorators describe a text completion, so a chat request uses their next fallback.
        return false;
    }
    used.add(name);
    return true;
  };
  for (const alternatives of chains) {
    for (const alternative of alternatives) {
      if (used.has(alternative.name) && alternative.name !== "additional_keys") break;
      if (accept(alternative)) break;
    }
  }
  const chatDepth = depth ?? (reverseDepth === undefined ? undefined : Math.max(0, options.messageCount - reverseDepth));
  return {
    text: body.join("\n").trim(),
    rules: {
      position: position ?? (chatDepth === undefined ? undefined : { depth: chatDepth }),
      role,
      scanDepth: numbers.get("scan_depth"),
      activateOnlyAfter: numbers.get("activate_only_after"),
      activateOnlyEvery: numbers.get("activate_only_every"),
      greetingIndex: numbers.get("is_greeting"),
      userIcon,
      ignoreOnMaxContext: flags.has("ignore_on_max_context"),
      activate: flags.has("activate"),
      dontActivate: flags.has("dont_activate"),
      keepAfterMatch: flags.has("keep_activate_after_match"),
      stopAfterMatch: flags.has("dont_activate_after_match"),
      disablesCharacterPrompt,
      additionalKeys,
      excludeKeys
    }
  };
}
