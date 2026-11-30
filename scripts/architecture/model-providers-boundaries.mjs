import { readFile } from "node:fs/promises";
import { isBuiltin } from "node:module";
import path from "node:path";
import ts from "typescript";
import { DEPENDENCY_SECTIONS } from "./package-policy.mjs";

export function isModelSdkSpecifier(specifier) {
  return /^(?:ai(?:\/|$)|@ai-sdk\/)/u.test(specifier);
}

function workspaceSpecifier(specifier) {
  return /^@kernelbrand(?:\/|$)/u.test(specifier);
}

function relativeSpecifier(specifier) {
  return /^\.\.?[\\/]/u.test(specifier);
}

function inside(directory, file) {
  const relative = path.relative(directory, file);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

function publishedDependencyNames(manifest) {
  return new Set(["dependencies", "optionalDependencies", "peerDependencies"].flatMap(section => Object.keys(manifest?.[section] ?? {})));
}

function dependencyName(specifier) {
  return /^(?:@[^/]+\/[^/]+|[^/]+)/u.exec(specifier)?.[0];
}

export function modelProvidersManifestViolations(manifest) {
  return DEPENDENCY_SECTIONS.flatMap(section =>
    Object.entries(manifest?.[section] ?? {}).flatMap(([name, version]) => {
      const localVersion = typeof version === "string" &&
        (/^(?:(?:workspace|file|link|portal):|npm:@kernelbrand\/)/u.test(version) || relativeSpecifier(version) || path.isAbsolute(version));
      return workspaceSpecifier(name) || localVersion
        ? [`${section} must resolve "${name}" outside the workspace`]
        : [];
    })
  );
}

export function modelProvidersImportViolation(directory, file, specifier, manifest, production) {
  if (relativeSpecifier(specifier)) {
    return inside(directory, path.resolve(path.dirname(file), specifier.replaceAll("\\", path.sep)))
      ? undefined : `imports "${specifier}" outside the published package`;
  }
  if (workspaceSpecifier(specifier) &&
    !(specifier === "@kernelbrand/model-providers" || specifier === "@kernelbrand/model-providers/metadata")) {
    return `imports workspace package "${specifier}"`;
  }
  if (production && !workspaceSpecifier(specifier) && !isBuiltin(specifier) &&
    !publishedDependencyNames(manifest).has(dependencyName(specifier))) {
    return `imports "${specifier}" without a published dependency declaration`;
  }
}

function metadataDependencies(file, source, report) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const dependencies = new Set();
  function add(node) {
    if (node && ts.isStringLiteralLike(node)) dependencies.add(node.text);
    else report("has a module dependency without a literal specifier");
  }
  function visit(node) {
    if (ts.isImportDeclaration(node)) {
      add(node.moduleSpecifier);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      add(node.moduleSpecifier);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      add(node.argument.literal);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      add(node.arguments[0]);
    } else if (ts.isImportEqualsDeclaration(node) ||
      (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "require")) {
      report("uses a CommonJS dependency");
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return dependencies;
}

function resolveMetadataDependency(directory, file, specifier) {
  if (!relativeSpecifier(specifier)) return undefined;
  const source = specifier.replaceAll("\\", path.sep).replace(/\.([mc]?)js$/u, ".$1ts");
  const target = path.resolve(path.dirname(file), source);
  return inside(directory, target) ? target : undefined;
}

function hasSourceAndDistEntries(exported, sourceEntry) {
  const distStem = sourceEntry.replace("./src/", "./dist/").slice(0, -3);
  const runtimeEntry = distStem + ".js";
  const typesEntry = distStem + ".d.ts";
  return exported?.development === sourceEntry && exported?.types === typesEntry &&
    exported?.default === runtimeEntry && Object.values(exported).every(target =>
      target === sourceEntry || target === runtimeEntry || target === typesEntry);
}

export async function checkModelMetadataGraph(packageDirectory, manifest, read = readFile) {
  const modelEntry = "./src/metadata/index.ts";
  if (!hasSourceAndDistEntries(manifest?.exports?.["./metadata"], modelEntry)) {
    return ["package.json must expose ./metadata from its own development, declaration, and runtime entry points."];
  }

  const publishedDeps = publishedDependencyNames(manifest);
  const metadataDirectory = path.resolve(packageDirectory, "src", "metadata");
  const pending = [path.resolve(packageDirectory, modelEntry)];
  const visited = new Set();
  const violations = [];
  while (pending.length > 0) {
    const file = pending.pop();
    if (visited.has(file)) continue;
    visited.add(file);
    const relative = path.relative(packageDirectory, file).split(path.sep).join("/");
    const report = message => violations.push(`${relative} ${message}.`);
    let source;
    try {
      source = await read(file, "utf8");
    } catch {
      report("cannot be read through the ./metadata dependency graph");
      continue;
    }
    for (const specifier of metadataDependencies(file, source, report)) {
      const target = resolveMetadataDependency(metadataDirectory, file, specifier);
      if (target) pending.push(target);
      else if (relativeSpecifier(specifier) || workspaceSpecifier(specifier) || isBuiltin(specifier) ||
        isModelSdkSpecifier(specifier) || !publishedDeps.has(dependencyName(specifier))) {
        report(`uses dependency "${specifier}" outside the browser metadata boundary`);
      }
    }
  }
  return violations;
}
