export type ParsedStreamSegment =
  | { readonly kind: "literal"; readonly text: string }
  | { readonly kind: "marker"; readonly tag: string; readonly value: string; readonly raw: string };

const MARKER_OPEN = "<|";
const MARKER_CLOSE = "|>";

/**
 * Distilled AIRI `llm-marker-parser`:
 * Stateful streaming parser that buffers inline control markers (`<|TAG:value|>` or `<|TAG|>`)
 * across arbitrary LLM delta chunk boundaries, emitting clean literal text segments and structured
 * markers in exact causal order without ever leaking half-broken control tags to TTS or UI.
 */
export class StreamingMarkerSplitter {
  private buffer = "";

  push(chunk: string): ParsedStreamSegment[] {
    if (!chunk) return [];
    this.buffer += chunk;
    const emitted: ParsedStreamSegment[] = [];

    for (;;) {
      const openIdx = this.buffer.indexOf(MARKER_OPEN);
      if (openIdx === -1) {
        // Hold trailing '<' in case next chunk starts with '|'
        if (this.buffer.endsWith("<")) {
          const safeLiteral = this.buffer.slice(0, -1);
          if (safeLiteral) emitted.push({ kind: "literal", text: safeLiteral });
          this.buffer = "<";
        } else {
          if (this.buffer) emitted.push({ kind: "literal", text: this.buffer });
          this.buffer = "";
        }
        break;
      }

      if (openIdx > 0) {
        emitted.push({ kind: "literal", text: this.buffer.slice(0, openIdx) });
        this.buffer = this.buffer.slice(openIdx);
      }

      const closeIdx = this.buffer.indexOf(MARKER_CLOSE, MARKER_OPEN.length);
      if (closeIdx === -1) {
        // Guard against runaway malformed marker (> 256 chars without close)
        if (this.buffer.length > 256) {
          emitted.push({ kind: "literal", text: this.buffer });
          this.buffer = "";
        }
        break;
      }

      const raw = this.buffer.slice(0, closeIdx + MARKER_CLOSE.length);
      const inner = this.buffer.slice(MARKER_OPEN.length, closeIdx).trim();
      this.buffer = this.buffer.slice(closeIdx + MARKER_CLOSE.length);

      const colonIdx = inner.indexOf(":");
      const tag = (colonIdx === -1 ? inner : inner.slice(0, colonIdx)).trim();
      const value = colonIdx === -1 ? "" : inner.slice(colonIdx + 1).trim();
      if (tag && /^[A-Za-z][A-Za-z0-9_.-]*$/u.test(tag)) {
        emitted.push({ kind: "marker", tag, value, raw });
      } else {
        emitted.push({ kind: "literal", text: raw });
      }
    }

    return emitted;
  }

  flush(): ParsedStreamSegment[] {
    if (!this.buffer) return [];
    const leftover = this.buffer;
    this.buffer = "";
    return [{ kind: "literal", text: leftover }];
  }
}

const SENTENCE_TERMINATOR = /([。！？；.!?;]+\s*|\n+)/u;

/**
 * Real-time sentence segmenter for low-latency streaming TTS (`speech_adapter`) & progressive channel chunks:
 * Accumulates literal text until a natural CJK/Latin clause boundary and minimum length threshold is reached.
 */
export class SentenceChunkSegmenter {
  private pending = "";

  constructor(private readonly minClauseChars = 8) {}

  push(literalDelta: string): string[] {
    if (!literalDelta) return [];
    this.pending += literalDelta;
    const sentences: string[] = [];

    for (;;) {
      const match = SENTENCE_TERMINATOR.exec(this.pending);
      if (!match || match.index === undefined) break;
      const cutEnd = match.index + match[0].length;
      if (cutEnd < this.minClauseChars) {
        // Look ahead for a later boundary if clause is tiny (e.g., "1. ")
        const rest = this.pending.slice(cutEnd);
        const nextMatch = SENTENCE_TERMINATOR.exec(rest);
        if (!nextMatch || nextMatch.index === undefined) break;
        const nextCut = cutEnd + nextMatch.index + nextMatch[0].length;
        sentences.push(this.pending.slice(0, nextCut));
        this.pending = this.pending.slice(nextCut);
        continue;
      }
      sentences.push(this.pending.slice(0, cutEnd));
      this.pending = this.pending.slice(cutEnd);
    }

    return sentences;
  }

  flush(): string[] {
    if (!this.pending) return [];
    const out = this.pending;
    this.pending = "";
    return [out];
  }
}
