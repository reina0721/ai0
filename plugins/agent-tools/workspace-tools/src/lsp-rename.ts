import { fileURLToPath } from "node:url";
import { z } from "zod";
import { readLspFile, resolveLspPath } from "./lsp-files.js";
import { sha256Hex } from "./file-policy.js";
import type { WorkspaceChangeSets } from "./change-set-tools.js";
import type { WorkspaceChange } from "./workspace-change-plan.js";
import type { AgentToolScope } from "@kernelbrand/protocol";

const position = z.object({ line: z.number().int().nonnegative(), character: z.number().int().nonnegative() });
const edits = z
  .array(z.object({ range: z.object({ start: position, end: position }), newText: z.string().max(1_048_576) }))
  .min(1)
  .max(8192);
const documentEdit = z.object({
  textDocument: z.object({ uri: z.string(), version: z.number().int().nullable() }),
  edits
});
const workspaceEdit = z.object({
  changes: z.record(edits).optional(),
  documentChanges: z.array(documentEdit).max(64).optional()
});

export function previewLanguageRename(
  root: string,
  scope: AgentToolScope,
  sets: WorkspaceChangeSets,
  original: { uri: string; version: number; sha256: string },
  reply: unknown
) {
  const edit = workspaceEdit.parse(reply);
  if (edit.changes && edit.documentChanges) throw new Error("Ambiguous workspace edit");
  const documents =
    edit.documentChanges ??
    Object.entries(edit.changes ?? {}).map(([uri, edits]) => ({ textDocument: { uri, version: null }, edits }));
  if (!documents.length || documents.length > 64) throw new Error("Rename requires between 1 and 64 documents");
  const expected = new Map<string, string>();
  const changes: WorkspaceChange[] = [];
  for (const { textDocument, edits } of documents) {
    const { uri, version } = textDocument;
    if (version !== null && (uri !== original.uri || version !== original.version))
      throw new Error("Stale language server version");
    const authorized = () => resolveLspPath(root, fileURLToPath(uri));
    const { relativePosixPath: path, absolutePath } = authorized();
    if (expected.has(path)) throw new Error("Duplicate target in language server response");
    const bytes = readLspFile(absolutePath, () => authorized().absolutePath);
    const digest = sha256Hex(bytes);
    if (uri === original.uri && digest !== original.sha256) throw new Error("Source changed during rename");
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const starts = [0];
    for (const match of text.matchAll(/\r\n|\r|\n/gu)) starts.push(match.index + match[0].length);
    function offset(p: z.infer<typeof position>) {
      const start = starts[p.line];
      if (start === undefined) throw new Error("Rename line out of bounds");
      const next = starts[p.line + 1];
      const width =
        (next === undefined ? text.length : next - (text.slice(next - 2, next) === "\r\n" ? 2 : 1)) - start;
      if (p.character > width) throw new Error("Rename column out of bounds");
      return start + p.character;
    }
    const replacements = edits
      .map((e) => ({ start: offset(e.range.start), end: offset(e.range.end), text: e.newText }))
      .sort((a, b) => a.start - b.start || a.end - b.end);
    let cursor = 0;
    const result: string[] = [];
    for (const replacement of replacements) {
      if (replacement.start < cursor || replacement.end < replacement.start)
        throw new Error("Overlapping or reversed rename edits");
      result.push(text.slice(cursor, replacement.start), replacement.text);
      cursor = replacement.end;
    }
    result.push(text.slice(cursor));
    expected.set(path, digest);
    changes.push({ kind: "modify", path, content: result.join("") });
  }
  return sets.preview(scope, changes, expected);
}
