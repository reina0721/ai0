import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { RE2JS } from "re2js";
import type { CharacterCardV3 } from "@kernelbrand/protocol/character-card";
import { interpolateCharacterNames, type CharacterIdentitySegment } from "./character.js";
import { parseLorebookDecorators, type CharacterPromptField, type LorebookPosition, type LorebookRole } from "./lorebook-decorators.js";

export type { CharacterPromptField, LorebookPosition, LorebookRole } from "./lorebook-decorators.js";

export interface CharacterContextMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly eventId?: string;
}

export interface StudioLoreEntry {
  readonly id: string;
  readonly keys: readonly string[];
  readonly secondaryKeys?: readonly string[];
  readonly priority?: number;
  readonly tokenBudget?: number;
  readonly content: string;
  readonly enabled?: boolean;
}

export interface PriorLorebookMatch {
  readonly count: number;
  readonly sourceEventIds: readonly string[];
}

export interface LorebookActivation {
  readonly id: string;
  readonly revisionKey: string;
  readonly text: string;
  readonly priority: number;
  readonly matchedKey: string;
  readonly depth: number;
  readonly position: LorebookPosition;
  readonly role: LorebookRole;
  readonly ignoreOnMaxContext: boolean;
  readonly sourceEventIds: readonly string[];
  readonly naturalMatch: boolean;
  readonly disablesCharacterPrompt?: CharacterPromptField;
}

export interface CharacterLorebookOptions {
  readonly card?: CharacterCardV3;
  /** Studio rows can edit or remove entries projected from the current card. */
  readonly referenceBooks?: readonly StudioLoreEntry[];
  /** Old independently authored Studio/YAML or simulation entries, without a card. */
  readonly legacyEntries?: readonly unknown[];
  /** Oldest first, restricted to visible surface messages. */
  readonly messages: readonly CharacterContextMessage[];
  readonly assistantCount?: number;
  readonly greetingIndex?: number;
  readonly activeUserIcon?: string;
  readonly priorMatches?: ReadonlyMap<string, PriorLorebookMatch>;
  readonly maxLoreTokens?: number;
  readonly maxRecursiveDepth?: number;
}

type CardBook = NonNullable<CharacterCardV3["data"]["character_book"]>;
type RawEntry = Readonly<Record<string, unknown>>;
type MatchRules = ReturnType<typeof parseLorebookDecorators>["rules"];
type TextEvidence = Readonly<{ text: string; sourceEventIds: readonly string[] }>;
type Match = { matchedKey: string; sourceEventIds: readonly string[] };

const MAX_SCAN_MESSAGES = 128;
const MAX_SCAN_TEXT_CHARS = 8_192;
const MAX_RECURSION_DEPTH = 8;
const MAX_PATTERN_CHARS = 256;
const MAX_PATTERN_PROGRAM = 512;
const CHARS_PER_TOKEN = 2.5;

function strings(value: unknown): string[] {
  if (typeof value === "string") return value.split(",").map(key => key.trim()).filter(Boolean);
  return Array.isArray(value) ? value.filter((key): key is string => typeof key === "string" && key.trim() !== "") : [];
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function budgetChars(tokens: number): number {
  return Math.max(0, Math.floor(tokens * CHARS_PER_TOKEN));
}

function clipCodePoints(text: string, codePoints: number): string {
  if (text.length <= codePoints) return text;
  return Array.from(text).slice(0, codePoints).join("");
}

function clippedTail(text: string): string {
  if (text.length <= MAX_SCAN_TEXT_CHARS) return text;
  const start = text.length - MAX_SCAN_TEXT_CHARS;
  const first = text.charCodeAt(start);
  return text.slice(first >= 0xdc00 && first <= 0xdfff ? start + 1 : start);
}

function deduplicateEventIds(evidence: readonly TextEvidence[]): string[] {
  return [...new Set(evidence.flatMap(message => message.sourceEventIds))];
}

function rawRecord(value: unknown): RawEntry | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as RawEntry : undefined;
}

function legacyEntry(row: StudioLoreEntry): RawEntry {
  return {
    id: row.id,
    keys: row.keys,
    secondary_keys: row.secondaryKeys,
    priority: row.priority,
    max_token_budget: row.tokenBudget,
    content: row.content,
    enabled: row.enabled
  };
}

interface EntrySource {
  readonly raw: RawEntry;
  readonly legacy: boolean;
  readonly studioId?: string;
}

function entrySources(book: CardBook | undefined, studio: readonly StudioLoreEntry[] | undefined, legacy: readonly unknown[] | undefined): EntrySource[] {
  if (legacy) return legacy.flatMap(value => {
    const raw = rawRecord(value);
    return raw ? [{ raw, legacy: true }] : [];
  });
  const current = book?.entries ?? [];
  if (!studio) return current.map(raw => ({ raw, legacy: false }));
  return studio.map(row => {
    const derived = /^ref-entry-(\d+)$/u.exec(row.id);
    const distilled = /^ref_distilled_(\d+)$/u.exec(row.id);
    const archived = distilled && current[Number(distilled[1]) - 1];
    const original = derived ? current[Number(derived[1])] : archived && archived.content === row.content ? archived : undefined;
    if (!original) return { raw: legacyEntry(row), legacy: true };
    return {
      raw: {
        ...original,
        ...legacyEntry(row),
        id: original.id,
        priority: derived && row.priority === 80 && original.priority === undefined ? undefined : row.priority,
        // 180 is the automatic Studio mirror value. Let v2/v3 entries use their book budget
        // until a specific Studio limit is set.
        max_token_budget: row.tokenBudget === 180 ? original.max_token_budget : row.tokenBudget
      },
      studioId: row.id,
      legacy: false
    };
  });
}

function keywordMatcher(pattern: string, regex: boolean, caseSensitive: boolean): ((text: string) => boolean) | undefined {
  if (!regex) {
    const key = caseSensitive ? pattern : pattern.toLowerCase();
    return text => (caseSensitive ? text : text.toLowerCase()).includes(key);
  }
  if (pattern.length > MAX_PATTERN_CHARS) return;
  try {
    const compiled = RE2JS.compile(pattern, caseSensitive ? 0 : RE2JS.CASE_INSENSITIVE);
    if (compiled.programSize() <= MAX_PATTERN_PROGRAM) return text => compiled.test(text);
  } catch {
    // A malformed or unsupported pattern does not activate the entry.
  }
}

type KeywordGroup = readonly { readonly text: string; readonly test: (message: string) => boolean }[];
function keywordGroup(keys: readonly string[], regex: boolean, sensitive: boolean): KeywordGroup | undefined {
  const result: Array<KeywordGroup[number]> = [];
  for (const text of keys) {
    const test = keywordMatcher(text, regex, sensitive);
    if (!test) return;
    result.push({ text, test });
  }
  return result;
}

interface Entry {
  readonly id: string;
  readonly revisionKey: string;
  readonly index: number;
  readonly priority: number;
  readonly order: number;
  readonly text: string;
  readonly position: LorebookPosition;
  readonly role: LorebookRole;
  readonly recursiveDepth: number;
  readonly tokenBudget: number;
  readonly scanDepth: number;
  readonly constant: boolean;
  readonly rules: MatchRules;
  readonly primary: KeywordGroup;
  readonly secondary: KeywordGroup;
  readonly secondaryMode: "all" | "any" | "ignore";
  readonly additional: readonly KeywordGroup[];
  readonly exclude: KeywordGroup;
}

const encoder = new TextEncoder();
function normalizeEntry(
  source: EntrySource,
  index: number,
  book: CardBook | undefined,
  options: CharacterLorebookOptions,
  sections: readonly CharacterIdentitySegment[]
): Entry | undefined {
  const { raw, legacy, studioId } = source;
  if (raw.enabled === false || typeof raw.content !== "string") return;
  const regex = raw.use_regex === true;
  const sensitive = raw.case_sensitive === true;
  const { text: body, rules } = parseLorebookDecorators(raw.content, {
    sections,
    messageCount: options.messages.length,
    greetingIndex: options.greetingIndex,
    userIcon: options.activeUserIcon,
    regex
  });
  const text = options.card ? interpolateCharacterNames(body, options.card.data.name).trim() : body;
  if (!text) return;
  const order = numberOr(raw.insertion_order, index);
  const priority = numberOr(raw.priority, typeof raw.insertion_order === "number" ? order : 50);
  const id = String(studioId ?? raw.id ?? raw.entry_id ?? `entry-${index}`);
  const tokenBudget = numberOr(raw.max_token_budget ?? raw.max_tokens, Infinity);
  const scanDepth = Math.max(0, Math.trunc(rules.scanDepth ?? numberOr(legacy ? undefined : book?.scan_depth, 1)));
  const position = rules.position ?? (raw.position === "before_char" ? "before_char" : "after_char");
  const role = rules.role ?? "user";
  const recursive = legacy || book?.recursive_scanning === true;
  const maximumDepth = Math.max(0, Math.min(MAX_RECURSION_DEPTH, Math.trunc(options.maxRecursiveDepth ?? 3)));
  const recursiveDepth = recursive ? Math.min(maximumDepth, Math.trunc(numberOr(raw.recursive_depth, maximumDepth))) : 0;
  const keys = strings(raw.keys ?? raw.key);
  const secondaryKeys = regex ? [] : strings(raw.secondary_keys);
  const secondaryMode = regex || (!legacy && raw.selective !== true) ? "ignore" : legacy ? "all" : "any";
  const constant = !regex && raw.constant === true;
  const primary = keywordGroup(regex ? keys.slice(0, 1) : keys, regex, sensitive);
  const secondary = keywordGroup(secondaryKeys, false, sensitive);
  const additional = rules.additionalKeys.map(keys => keywordGroup(keys, regex, sensitive));
  const exclude = keywordGroup(rules.excludeKeys, false, sensitive);
  if (!primary || !secondary || !exclude || additional.some(group => !group)) return;
  const revisionKey = bytesToHex(sha256(encoder.encode(JSON.stringify([
    id, index, raw.content, options.card?.data.name, keys, secondaryKeys, secondaryMode,
    raw.scan_depth, book?.scan_depth, book?.recursive_scanning, regex, sensitive, constant, recursiveDepth,
    tokenBudget, priority, order, raw.position
  ]))));
  return { id, revisionKey, text, index, order, priority, position, role, tokenBudget, recursiveDepth, scanDepth, constant, rules,
    primary, secondary, secondaryMode, additional: additional.filter((item): item is KeywordGroup => item !== undefined), exclude };
}

function anyKeyword(group: KeywordGroup, evidence: readonly TextEvidence[]): { key: string; message: TextEvidence } | undefined {
  for (const { text: key, test } of group) {
    const message = evidence.find(item => test(item.text));
    if (message) return { key, message };
  }
}

function matchKeywords(entry: Entry, evidence: readonly TextEvidence[]): Match | undefined {
  if (anyKeyword(entry.exclude, evidence)) return;
  const primary = entry.constant ? undefined : anyKeyword(entry.primary, evidence);
  if (!entry.constant && !primary) return;
  const sources = primary ? [primary.message] : [];
  if (!entry.constant && entry.secondaryMode === "all") {
    for (const key of entry.secondary) {
      const match = anyKeyword([key], evidence);
      if (!match) return;
      sources.push(match.message);
    }
  }
  if (!entry.constant && entry.secondaryMode === "any" && entry.secondary.length > 0) {
    const match = anyKeyword(entry.secondary, evidence);
    if (!match) return;
    sources.push(match.message);
  }
  for (const group of entry.additional) {
    const match = anyKeyword(group, evidence);
    if (!match) return;
    sources.push(match.message);
  }
  return { matchedKey: primary?.key ?? "", sourceEventIds: deduplicateEventIds(sources) };
}

function allowsMatch(entry: Entry, options: CharacterLorebookOptions, assistantCount: number): boolean {
  const { rules, revisionKey } = entry;
  return (rules.greetingIndex === undefined || rules.greetingIndex === options.greetingIndex) &&
    (rules.userIcon === undefined || rules.userIcon === options.activeUserIcon) &&
    !(rules.stopAfterMatch && (options.priorMatches?.get(revisionKey)?.count ?? 0) >= 2) &&
    (rules.activate || (!rules.dontActivate &&
      (rules.activateOnlyAfter === undefined || assistantCount >= rules.activateOnlyAfter) &&
      (rules.activateOnlyEvery === undefined || assistantCount % rules.activateOnlyEvery === 0)));
}

export function selectLorebookEntries(options: CharacterLorebookOptions, sections: readonly CharacterIdentitySegment[] = []): LorebookActivation[] {
  const book = options.card?.data.character_book;
  const tokens = Math.min(options.maxLoreTokens ?? 400, numberOr(book?.token_budget, Infinity));
  if (!(tokens > 0)) return [];
  const assistantCount = options.assistantCount ?? options.messages.filter(message => message.role === "assistant").length;
  const scan = options.messages.slice(-MAX_SCAN_MESSAGES).map(({ text, eventId }) => ({
    text: clippedTail(text),
    sourceEventIds: eventId ? [eventId] : []
  }));
  const entries = entrySources(book, options.referenceBooks, options.legacyEntries)
    .flatMap((source, index) => {
      const entry = normalizeEntry(source, index, book, options, sections);
      return entry && allowsMatch(entry, options, assistantCount) ? [entry] : [];
    });
  const activated: Array<{ entry: Entry; activation: LorebookActivation }> = [];
  const seen = new Set<string>();
  let frontier: readonly TextEvidence[] = [];
  for (let depth = 0; depth <= MAX_RECURSION_DEPTH; depth++) {
    const next: TextEvidence[] = [];
    for (const entry of entries) {
      if (seen.has(entry.revisionKey) || depth > entry.recursiveDepth) continue;
      const evidence = depth === 0 ? (entry.scanDepth > 0 ? scan.slice(-entry.scanDepth) : []) : frontier;
      const natural = entry.rules.activate && depth === 0
        ? { matchedKey: "", sourceEventIds: [] }
        : matchKeywords(entry, evidence);
      const previous = depth === 0 && entry.rules.keepAfterMatch ? options.priorMatches?.get(entry.revisionKey) : undefined;
      const sticky = !natural && previous && previous.count >= 2 ? previous : undefined;
      if (!natural && !sticky) continue;
      const { id, revisionKey, position, role, priority, rules } = entry;
      const text = clipCodePoints(entry.text, budgetChars(entry.tokenBudget));
      if (!text) continue;
      const sourceEventIds = natural?.sourceEventIds ?? sticky!.sourceEventIds;
      seen.add(revisionKey);
      activated.push({
        entry,
        activation: { id, revisionKey, text, matchedKey: natural?.matchedKey ?? "", depth, priority, position, role,
          ignoreOnMaxContext: rules.ignoreOnMaxContext, sourceEventIds, naturalMatch: natural !== undefined,
          disablesCharacterPrompt: rules.disablesCharacterPrompt }
      });
      next.push({ text: clippedTail(text), sourceEventIds });
    }
    if (!next.length) break;
    frontier = next;
  }

  let remaining = budgetChars(tokens);
  const output: typeof activated = [];
  for (const hit of activated.sort((a, b) => b.entry.priority - a.entry.priority || a.entry.index - b.entry.index)) {
    const separator = Number(output.length > 0);
    if (remaining <= separator) break;
    const text = clipCodePoints(hit.activation.text, remaining - separator);
    output.push({ entry: hit.entry, activation: { ...hit.activation, text } });
    remaining -= [...text].length + separator;
  }
  return output.sort((a, b) => a.entry.order - b.entry.order || a.entry.index - b.entry.index).map(hit => hit.activation);
}

export function simulateLorebookEntries(entries: readonly unknown[], utterance: string, maxRecursiveDepth = 3, maxLoreTokens?: number) {
  return selectLorebookEntries({ legacyEntries: entries, messages: [{ role: "user", text: utterance }], maxRecursiveDepth, maxLoreTokens })
    .map(({ id, text, matchedKey, depth, priority }) => ({ id, content: text, matched_key: matchedKey, depth, priority }));
}
