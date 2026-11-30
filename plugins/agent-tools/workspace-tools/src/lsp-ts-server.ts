import { readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { createMessageConnection, StreamMessageReader, StreamMessageWriter } from "vscode-jsonrpc/node.js";
import { sha256Hex } from "./file-policy.js";
import { readLspFile, resolveLspPath } from "./lsp-files.js";

// The plugin starts this process with its own compiler. Project files are input data.
const root = process.argv[2]!;
const project = resolveLspPath(root, process.argv[3]!, true).absolutePath;
const lib = realpathSync(dirname(ts.getDefaultLibFilePath({})));
const rpc = createMessageConnection(
  new StreamMessageReader(process.stdin),
  new StreamMessageWriter(process.stdout)
);
type Position = { line: number; character: number };
type Query = { textDocument: { uri: string }; position: Position };
type Document = { uri: string; version: number; text: string };
const documents = new Map<string, Document>();
let revision = 0;
let files: string[] = [];
let options: ts.CompilerOptions = {};
let references: readonly ts.ProjectReference[] | undefined;
const contents = new Map<string, string | undefined>();

function authorized(path: string) {
  try {
    return resolveLspPath(root, resolve(project, path), true).absolutePath;
  } catch {
    return undefined;
  }
}
function readable(path: string) {
  // The fixed compiler's built-in declaration files are the only external reads.
  const abs = resolve(project, path);
  if (dirname(abs) === lib && /^lib[.\w-]*\.d\.ts$/i.test(basename(abs))) return abs;
  return authorized(abs);
}
function read(path: string) {
  const abs = readable(path);
  if (!abs) return;
  const open = documents.get(abs);
  if (open) return open.text;
  if (!contents.has(abs)) {
    let value: string | undefined;
    try {
      const bytes = readLspFile(abs, () => readable(path));
      value = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      /* The compiler probes paths which may not exist. */
    }
    contents.set(abs, value);
  }
  return contents.get(abs);
}

function entries(path: string): { files: string[]; directories: string[] } {
  const dir = authorized(path);
  const files: string[] = [];
  const directories: string[] = [];
  if (!dir) return { files, directories };
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const target = authorized(resolve(dir, entry.name));
      if (!target) continue;
      try {
        // Classify authorized links through their targets. A link may disappear during a scan.
        const type = entry.isSymbolicLink() ? statSync(target) : entry;
        if (type.isDirectory()) directories.push(entry.name);
        else if (type.isFile()) files.push(entry.name);
      } catch { /* The next query refreshes the project. */ }
    }
  } catch { /* The compiler probes paths which may not exist. */ }
  return { files, directories };
}

// Use the pinned compiler's config glob semantics with a workspace-authorized directory reader.
const matchFiles = (ts as typeof ts & { matchFiles(
  path: string, extensions: readonly string[] | undefined, excludes: readonly string[] | undefined,
  includes: readonly string[] | undefined, caseSensitive: boolean, currentDirectory: string,
  depth: number | undefined, entries: (path: string) => { files: string[]; directories: string[] },
  realpath: (path: string) => string
): string[] }).matchFiles;

const hostFs = {
  fileExists(path: string) {
    const candidate = readable(path);
    return candidate !== undefined && ts.sys.fileExists(candidate);
  },
  readFile: read,
  directoryExists(path: string) {
    const candidate = authorized(path);
    return candidate !== undefined && ts.sys.directoryExists(candidate);
  },
  getDirectories: (path: string) => entries(path).directories,
  readDirectory: (
    path: string,
    extensions?: readonly string[],
    excludes?: readonly string[],
    includes?: readonly string[],
    depth?: number
  ) => matchFiles(path, extensions, excludes, includes, ts.sys.useCaseSensitiveFileNames, project, depth,
    entries, value => authorized(value) ?? value)
};
const host: ts.LanguageServiceHost = {
  ...hostFs,
  getCurrentDirectory: () => project,
  getCompilationSettings: () => options,
  getProjectReferences: () => references,
  getScriptFileNames: () => files,
  getProjectVersion: () => String(revision),
  getScriptVersion: (path) => sha256Hex(read(path) ?? ""),
  getScriptSnapshot: (path) => {
    const text = read(path);
    return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
  },
  getDefaultLibFileName: ts.getDefaultLibFilePath
};
const service = ts.createLanguageService(host);
function refresh(file: string) {
  // A dependency can appear or disappear without changing the open document or its project file list.
  service.cleanupSemanticCache();
  contents.clear();
  revision++;
  const configPath = ["tsconfig.json", "jsconfig.json"]
    .map((name) => resolve(project, name))
    .find(hostFs.fileExists);
  let config: unknown = {
    compilerOptions: {
      target: "ESNext",
      moduleResolution: "bundler",
      module: "ESNext",
      allowJs: true,
      checkJs: true
    }
  };
  if (configPath) {
    const parsed = ts.readConfigFile(configPath, read);
    if (parsed.error) throw new Error(ts.flattenDiagnosticMessageText(parsed.error.messageText, "\n"));
    config = parsed.config;
  }
  const parsed = ts.parseJsonConfigFileContent(
    config,
    { ...hostFs, useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames },
    project,
    {},
    configPath
  );
  options = { ...parsed.options, noEmit: true };
  references = parsed.projectReferences?.filter(reference => authorized(reference.path));
  files = [...new Set([...parsed.fileNames, file])];
}
function resolveQuery(q: Query) {
  const file = authorized(fileURLToPath(q.textDocument.uri));
  if (!file || !documents.has(file)) throw new Error("Document is unavailable");
  refresh(file);
  const program = service.getProgram();
  const src = program?.getSourceFile(file);
  if (!src) throw new Error("Document could not be parsed");
  return { file, src, program };
}
function position(source: ts.SourceFile, start: number) {
  return source.getLineAndCharacterOfPosition(start);
}
function range(source: ts.SourceFile, span: ts.TextSpan) {
  return { start: position(source, span.start), end: position(source, span.start + span.length) };
}
function offset(src: ts.SourceFile, p: Position) {
  const at = src.getPositionOfLineAndCharacter(p.line, p.character);
  const actual = position(src, at);
  if (actual.line !== p.line || actual.character !== p.character)
    throw new Error("Position outside document");
  return at;
}
rpc.onRequest("initialize", () => ({
  capabilities: {
    positionEncoding: "utf-16",
    textDocumentSync: 1,
    definitionProvider: true,
    referencesProvider: true,
    hoverProvider: true,
    workspaceSymbolProvider: true,
    renameProvider: true,
    diagnosticProvider: { interFileDependencies: true, workspaceDiagnostics: false }
  }
}));
rpc.onNotification("textDocument/didOpen", ({ textDocument }: { textDocument: Document }) => {
  const path = authorized(fileURLToPath(textDocument.uri));
  if (path) documents.set(path, textDocument);
});
rpc.onNotification("textDocument/didClose", ({ textDocument }: Query) => {
  // The mapped file can have moved since didOpen. Discard the snapshot by URI.
  for (const [path, document] of documents) {
    if (document.uri === textDocument.uri) documents.delete(path);
  }
});
for (const method of ["definition", "references"] as const) {
  rpc.onRequest("textDocument/" + method, (q: Query) => {
    const { file, src, program } = resolveQuery(q);
    const pos = offset(src, q.position);
    const spans =
      method === "definition"
        ? service.getDefinitionAtPosition(file, pos)
        : service.getReferencesAtPosition(file, pos);
    return (spans ?? [])
      .flatMap((span) => {
        const target = authorized(span.fileName);
        const source = target && program?.getSourceFile(target);
        return source && target
          ? [{ uri: pathToFileURL(target).href, range: range(source, span.textSpan) }]
          : [];
      })
      .slice(0, 500);
  });
}
rpc.onRequest("textDocument/rename", (q: Query & { newName:string }) => {
  const {file,src,program} = resolveQuery(q);
  const at = offset(src,q.position);
  const info = service.getRenameInfo(file,at,{allowRenameOfImportPath:false});
  if (!info.canRename) throw new Error(info.localizedErrorMessage);
  const changes: Record<string,{ range: ReturnType<typeof range>; newText:string }[]> = {};
  for (const item of service.findRenameLocations(file,at,false,false,true) ?? []) {
    const path = authorized(item.fileName);
    const source = path && program?.getSourceFile(path);
    if (!path || !source) throw new Error("Rename target outside project");
    (changes[pathToFileURL(path).href] ??= []).push({range:range(source,item.textSpan),
      newText:(item.prefixText ?? "") + q.newName + (item.suffixText ?? "")});
  }
  return {changes};
});
rpc.onRequest("textDocument/hover", (q: Query) => {
  const { file, src } = resolveQuery(q);
  const info = service.getQuickInfoAtPosition(file, offset(src, q.position));
  return info
    ? {
        contents: { kind: "plaintext", value: ts.displayPartsToString(info.displayParts) },
        range: range(src, info.textSpan)
      }
    : null;
});
rpc.onRequest("textDocument/diagnostic", (q: Query) => {
  const { file, src } = resolveQuery(q);
  return {
    kind: "full",
    items: [...service.getSyntacticDiagnostics(file), ...service.getSemanticDiagnostics(file)]
      .slice(0, 500)
      .map((d) => ({
        code: d.code,
        severity: d.category === ts.DiagnosticCategory.Error ? 1 : 2,
        message: ts.flattenDiagnosticMessageText(d.messageText, "\n"),
        range: range(src, { start: d.start ?? 0, length: d.length ?? 0 })
      }))
  };
});
const symbolKinds: Readonly<Record<string, number>> = {
  class: 5, method: 6, property: 7, enum: 10, interface: 11, function: 12, const: 14,
  constructor: 9, module: 2, type: 26
};
rpc.onRequest("workspace/symbol", ({ query }: { query: string }) => {
  const file = documents.keys().next().value;
  if (!file) return [];
  refresh(file);
  const program = service.getProgram();
  return service.getNavigateToItems(query, 500, undefined, true, true).flatMap(item => {
    const target = authorized(item.fileName);
    const source = target && program?.getSourceFile(target);
    if (!source || !target) return [];
    return [{
      name: item.name,
      kind: symbolKinds[item.kind] ?? 13,
      containerName: item.containerName,
      location: { uri: pathToFileURL(target).href, range: range(source, item.textSpan) }
    }];
  });
});
rpc.onRequest("shutdown", () => {
  service.dispose();
  return null;
});
rpc.onNotification("exit", () => process.exit());
process.stdin.on("end", () => process.exit());
rpc.listen();
