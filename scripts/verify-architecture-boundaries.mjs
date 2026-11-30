import { findOwnershipViolations } from "./architecture/ownership.mjs";
import {
  checkModelMetadataGraph,
  isModelSdkSpecifier,
  modelProvidersImportViolation,
  modelProvidersManifestViolations
} from "./architecture/model-providers-boundaries.mjs";
import {
  HEADLESS_CORES,
  INTERNAL_ALLOWLIST,
  SHARED_LIBRARY_DEPENDENCIES,
  PLUGIN_ALLOWED_INTERNAL_DEPENDENCIES,
  AGENT_DOMAIN_TERMS,
  HOST_CONSOLE_FORBIDDEN_PLUGIN_DEPS,
  DEPENDENCY_SECTIONS,
  SOURCE_EXTENSIONS,
  WALK_IGNORED_DIRECTORIES,
  DESIGN_SYSTEM_DIRECTORIES,
  HEADLESS_FORBIDDEN_DEPENDENCIES
} from "./architecture/package-policy.mjs";
import { stripComments, executableCodeOnly, moduleSpecifiers, facetDeclarations } from "./architecture/source-scanner.mjs";
import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const violations = [];

function relativePath(filePath) {
  return path.relative(repoRoot, filePath).split(path.sep).join("/") || ".";
}

function report(rule, message) {
  violations.push(`[${rule}] ${message}`);
}

async function pathInfo(filePath) {
  try {
    return await stat(filePath);
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
}

async function readJson(filePath, rule) {
  let source;
  try {
    source = await readFile(filePath, "utf8");
  } catch (error) {
    report(rule, `Cannot read ${relativePath(filePath)}: ${error.message}`);
    return undefined;
  }

  try {
    return JSON.parse(source);
  } catch (error) {
    report(rule, `Invalid JSON in ${relativePath(filePath)}: ${error.message}`);
    return undefined;
  }
}

async function walkFiles(root, options = {}) {
  const {
    include = () => true,
    ignoredDirectories = WALK_IGNORED_DIRECTORIES,
  } = options;
  const rootInfo = await pathInfo(root);
  if (!rootInfo?.isDirectory()) return [];

  const files = [];
  const pending = [root];

  while (pending.length > 0) {
    const directory = pending.pop();
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));

    for (const entry of entries) {
      const absolutePath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!ignoredDirectories.has(entry.name)) pending.push(absolutePath);
      } else if (entry.isFile() && include(absolutePath)) {
        files.push(absolutePath);
      }
      // Directory symlinks are deliberately not followed. This prevents a
      // workspace link (notably pnpm's node_modules links) from escaping the
      // repository scan or causing cycles.
    }
  }

  return files.sort((left, right) => left.localeCompare(right));
}

function dependencyEntries(packageJson) {
  const entries = [];
  for (const section of DEPENDENCY_SECTIONS) {
    const dependencies = packageJson?.[section];
    if (dependencies === undefined) continue;
    if (!dependencies || typeof dependencies !== "object" || Array.isArray(dependencies)) {
      entries.push({ section, name: undefined, invalid: true });
      continue;
    }
    for (const name of Object.keys(dependencies)) entries.push({ section, name });
  }
  return entries;
}

function matchesPackage(specifier, packageName) {
  return specifier === packageName || specifier.startsWith(`${packageName}/`);
}

function isForbiddenHeadlessDependency(name) {
  return HEADLESS_FORBIDDEN_DEPENDENCIES.some((forbidden) => {
    if (forbidden.endsWith("/")) return name.startsWith(forbidden);
    if (forbidden === "live2d") return name.toLowerCase().includes("live2d");
    return matchesPackage(name, forbidden);
  });
}

async function verifyPackageLayout() {
  const rule = "Invariant 1: declared workspace package layout";
  const packagesDirectory = path.join(repoRoot, "packages");
  const info = await pathInfo(packagesDirectory);
  if (!info?.isDirectory()) {
    report(rule, "Required packages/ directory is missing.");
    return [];
  }

  const entries = await readdir(packagesDirectory, { withFileTypes: true });
  const actualDirectories = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  const unregisteredDirectories = actualDirectories.filter((name) => !Object.hasOwn(INTERNAL_ALLOWLIST, name));
  const missingDirectories = Object.keys(INTERNAL_ALLOWLIST).filter((name) => !actualDirectories.includes(name));
  const unexpectedFiles = entries.filter((entry) => !entry.isDirectory()).map((entry) => entry.name).sort();

  if (unregisteredDirectories.length > 0) {
    report(rule, `Workspace packages need an internal dependency policy: ${unregisteredDirectories.join(", ")}.`);
  }
  if (missingDirectories.length > 0) {
    report(rule, `Missing registered workspace packages: ${missingDirectories.join(", ")}.`);
  }
  if (unexpectedFiles.length > 0) {
    report(rule, `Unexpected entries at the package root: ${unexpectedFiles.join(", ")}.`);
  }

  for (const name of actualDirectories) {
    const packageJsonPath = path.join(packagesDirectory, name, "package.json");
    const pkg = await readJson(packageJsonPath, rule);
    if (pkg && pkg.name !== `@kernelbrand/${name}`) {
      report(rule, `${relativePath(packageJsonPath)} must declare the name @kernelbrand/${name}.`);
    }
  }
  return actualDirectories;
}

async function verifyProtocolBoundaries() {
  const rule = "Invariant 2: protocol zero-dependency";
  const protocolDirectory = path.join(repoRoot, "packages", "protocol");
  const packageJsonPath = path.join(protocolDirectory, "package.json");
  const packageJson = await readJson(packageJsonPath, rule);

  if (packageJson) {
    const dependencies = packageJson.dependencies;
    if (dependencies !== undefined && (!dependencies || typeof dependencies !== "object" || Array.isArray(dependencies))) {
      report(rule, `${relativePath(packageJsonPath)} dependencies must be an object.`);
    } else {
      const forbidden = Object.keys(dependencies ?? {}).filter((name) => name !== "zod");
      if (forbidden.length > 0) {
        report(rule, `${relativePath(packageJsonPath)} dependencies may contain only zod; found: ${forbidden.join(", ")}.`);
      }
    }
  }

  const sourceDirectory = path.join(protocolDirectory, "src");
  if (!(await pathInfo(sourceDirectory))?.isDirectory()) {
    report(rule, `Required source directory ${relativePath(sourceDirectory)} is missing.`);
    return;
  }

  const forbiddenNodeModules = ["node:fs", "node:sqlite", "node:http"];
  const sourceFiles = await walkFiles(sourceDirectory, {
    include: (filePath) => SOURCE_EXTENSIONS.has(path.extname(filePath)),
  });

  for (const filePath of sourceFiles) {
    const source = await readFile(filePath, "utf8");
    for (const specifier of moduleSpecifiers(source, filePath)) {
      if (
        forbiddenNodeModules.some((name) => matchesPackage(specifier, name)) ||
        specifier === "@kernelbrand" ||
        specifier.startsWith("@kernelbrand/")
      ) {
        report(rule, `${relativePath(filePath)} imports forbidden module "${specifier}".`);
      }
    }
  }
}

async function verifyPluginBoundaries(workspacePackages) {
  const rule = "Invariant 3: plugins universal zero-backdoor";
  const pluginsDirectory = path.join(repoRoot, "plugins");
  if (!(await pathInfo(pluginsDirectory))?.isDirectory()) {
    report(rule, "Required plugins/ directory is missing.");
    return;
  }

  const packageJsonFiles = await walkFiles(pluginsDirectory, {
    include: (filePath) => path.basename(filePath) === "package.json",
  });

  for (const packageJsonPath of packageJsonFiles) {
    const packageJson = await readJson(packageJsonPath, rule);
    if (!packageJson) continue;

    for (const dependency of dependencyEntries(packageJson)) {
      if (dependency.invalid) {
        report(rule, `${relativePath(packageJsonPath)} ${dependency.section} must be an object.`);
      } else if (
        dependency.name.startsWith("@kernelbrand/") &&
        !PLUGIN_ALLOWED_INTERNAL_DEPENDENCIES.has(dependency.name)
      ) {
        report(
          rule,
          `${relativePath(packageJsonPath)} ${dependency.section} contains forbidden internal dependency "${dependency.name}"; among @kernelbrand/* packages, plugins may depend only on @kernelbrand/protocol and @kernelbrand/sdk.`,
        );
      }
    }
  }

  const sourceFiles = await walkFiles(pluginsDirectory, {
    include: (filePath) => SOURCE_EXTENSIONS.has(path.extname(filePath)),
  });
  const forbiddenHostDirectories = [
    ...workspacePackages.filter(name => !PLUGIN_ALLOWED_INTERNAL_DEPENDENCIES.has("@kernelbrand/" + name))
      .map(name => ({ packageName: "@kernelbrand/" + name, directory: path.resolve(repoRoot, "packages", name) })),
    { packageName: "@kernelbrand/console-webui", directory: path.resolve(repoRoot, "apps", "console") },
    { packageName: "@kernelbrand/daemon", directory: path.resolve(repoRoot, "apps", "daemon") },
  ];

  for (const filePath of sourceFiles) {
    const source = await readFile(filePath, "utf8");
    for (const specifier of moduleSpecifiers(source, filePath)) {
      if (specifier.startsWith("@kernelbrand/") &&
          ![...PLUGIN_ALLOWED_INTERNAL_DEPENDENCIES].some(name => matchesPackage(specifier, name))) {
        report(rule, `${relativePath(filePath)} imports forbidden package "${specifier}".`);
        continue;
      }

      if (!specifier.startsWith(".") && !specifier.startsWith("..\\")) continue;
      const normalizedSpecifier = specifier.replace(/[?#].*$/, "").replaceAll("\\", path.sep);
      const resolvedImport = path.resolve(path.dirname(filePath), normalizedSpecifier);
      const escapedTarget = forbiddenHostDirectories.find(({ directory }) => {
        const relative = path.relative(directory, resolvedImport);
        return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
      });
      if (escapedTarget) {
        report(
          rule,
          `${relativePath(filePath)} uses a relative backdoor import "${specifier}" into ${escapedTarget.packageName}.`,
        );
      }
    }
  }
}

async function verifyWorkspaceDependencies(workspacePackages) {
  const rule = "Invariant 4: workspace dependency direction and headless purity";
  const packagesRoot = path.join(repoRoot, "packages");
  for (const name of workspacePackages) {
    const packageRoot = path.join(packagesRoot, name);
    const packageJsonPath = path.join(packageRoot, "package.json");
    const manifest = await readJson(packageJsonPath, rule);
    const allowed = Object.hasOwn(INTERNAL_ALLOWLIST, name) ? INTERNAL_ALLOWLIST[name] : [];
    const headless = HEADLESS_CORES.includes(name);
    const sharedLibrary = Object.hasOwn(SHARED_LIBRARY_DEPENDENCIES, name);
    const check = (specifier, file) => {
      const self = "@kernelbrand/" + name;
      const publicSelfReference = matchesPackage(specifier, self) &&
        Object.hasOwn(manifest?.exports ?? {}, "." + specifier.slice(self.length));
      if (specifier.startsWith("@kernelbrand/") && !publicSelfReference && !allowed.some(dep => matchesPackage(specifier, "@kernelbrand/" + dep))) {
        report(rule, relativePath(file) + ' uses forbidden internal dependency "' + specifier + '".');
      }
      if ((headless || sharedLibrary) && isForbiddenHeadlessDependency(specifier)) {
        report(rule, relativePath(file) + ' uses non-headless dependency "' + specifier + '".');
      }
    };
    for (const dependency of dependencyEntries(manifest)) {
      if (dependency.invalid) report(rule, relativePath(packageJsonPath) + " has an invalid " + dependency.section + " section.");
      else check(dependency.name, packageJsonPath);
    }
    const files = await walkFiles(packageRoot, {
      include: file => SOURCE_EXTENSIONS.has(path.extname(file))
    });
    for (const file of files) {
      const source = await readFile(file, "utf8");
      for (const specifier of moduleSpecifiers(source, file)) {
        check(specifier, file);
        if (!specifier.startsWith(".")) continue;
        const target = path.resolve(path.dirname(file), specifier.replace(/[?#].*$/, "").replaceAll("\\", path.sep));
        const [other] = path.relative(packagesRoot, target).split(path.sep);
        if (workspacePackages.includes(other) && other !== name) check("@kernelbrand/" + other, file);
      }
      if (name === "agent-core" && AGENT_DOMAIN_TERMS.test(stripComments(source))) {
        report(rule, relativePath(file) + " contains a cognition or persona domain term.");
      }
      if ((headless || name === "gateway") && relativePath(file) !== "packages/cognition-core/src/kernel/virtual-clock.ts" &&
          /\bDate\s*\.\s*now\s*\(/.test(executableCodeOnly(source))) {
        report(rule, relativePath(file) + " calls raw Date.now(); inject VirtualClock instead.");
      }
    }
  }
}

async function verifyDesignSystemModularity() {
  const rule = "Invariant 5: console design-system modularity";
  const designSystemDirectory = path.join(repoRoot, "apps", "console", "src", "design-system");
  if (!(await pathInfo(designSystemDirectory))?.isDirectory()) {
    report(rule, `Required directory ${relativePath(designSystemDirectory)} is missing.`);
    return;
  }

  for (const directoryName of DESIGN_SYSTEM_DIRECTORIES) {
    const directory = path.join(designSystemDirectory, directoryName);
    if (!(await pathInfo(directory))?.isDirectory()) {
      report(rule, `Missing required design-system subdirectory ${relativePath(directory)}.`);
    }
  }

  const monolithPath = path.join(designSystemDirectory, "index.tsx");
  if ((await pathInfo(monolithPath))?.isFile()) {
    report(rule, `${relativePath(monolithPath)} is forbidden; components must live in the five design-system subdirectories.`);
  }
}

async function verifyNoStaticSchemas() {
  const rule = "Invariant 6: no split-brain static schemas";
  const schemaFiles = await walkFiles(repoRoot, {
    include: (filePath) => filePath.toLowerCase().endsWith(".schema.json"),
  });

  for (const filePath of schemaFiles) {
    report(rule, `Hand-maintained schema file ${relativePath(filePath)} is forbidden outside generated build output.`);
  }
}

function matchesAnyPrefix(name, patterns) {
  return patterns.some((pattern) =>
    pattern.endsWith("/") ? name.startsWith(pattern) : matchesPackage(name, pattern)
  );
}

async function verifyHostZeroPluginPollution() {
  const rule = "Invariant 7: host zero-plugin-pollution & reverse-dependency lock";
  const pluginsRoot = path.resolve(repoRoot, "plugins");
  const hostRoots = [path.join(repoRoot, "packages"), path.join(repoRoot, "apps")];

  for (const forbiddenPath of [
    path.join(repoRoot, "apps", "console", "src", "webchat"),
    path.join(repoRoot, "apps", "daemon", "src", "webchat-runs.ts"),
    path.join(repoRoot, "apps", "daemon", "src", "profiles"),
  ]) {
    if (await pathInfo(forbiddenPath)) {
      report(
        rule,
        `Plugin implementation path ${relativePath(forbiddenPath)} must live inside plugins/**, not inside host apps.`,
      );
    }
  }

  for (const hostRoot of hostRoots) {
    const pkgFiles = await walkFiles(hostRoot, {
      include: (filePath) => path.basename(filePath) === "package.json",
    });

    for (const pkgPath of pkgFiles) {
      const pkg = await readJson(pkgPath, rule);
      if (!pkg) continue;
      const relPkg = relativePath(pkgPath);
      for (const dep of dependencyEntries(pkg)) {
        if (dep.invalid) continue;
        if (dep.name.startsWith("@kernelbrand/plugin-")) {
          report(
            rule,
            `${relPkg} ${dep.section} depends on plugin package "${dep.name}"; host packages/apps must never depend on specific plugins at compile time.`,
          );
        }
        if (relPkg === "apps/console/package.json" && matchesAnyPrefix(dep.name, HOST_CONSOLE_FORBIDDEN_PLUGIN_DEPS)) {
          report(
            rule,
            `${relPkg} ${dep.section} contains plugin-specific UI dependency "${dep.name}"; move it into the plugin package's own dependency closure.`,
          );
        }
      }
    }

    const srcFiles = await walkFiles(hostRoot, {
      include: (filePath) =>
        SOURCE_EXTENSIONS.has(path.extname(filePath)) &&
        !/\.(?:test|spec)\.[cm]?[jt]sx?$/iu.test(filePath),
    });

    for (const filePath of srcFiles) {
      const source = await readFile(filePath, "utf8");
      const relFile = relativePath(filePath);
      for (const specifier of moduleSpecifiers(source, filePath)) {
        if (specifier.startsWith("@kernelbrand/plugin-")) {
          report(
            rule,
            `${relFile} imports plugin package "${specifier}"; host code must mount plugins dynamically via manifests and SDK contracts.`,
          );
          continue;
        }
        if (specifier.startsWith(".") || specifier.startsWith("..\\")) {
          const normalized = specifier.replace(/[?#].*$/, "").replaceAll("\\", path.sep);
          const resolved = path.resolve(path.dirname(filePath), normalized);
          const relToPlugins = path.relative(pluginsRoot, resolved);
          if (relToPlugins === "" || (!relToPlugins.startsWith("..") && !path.isAbsolute(relToPlugins))) {
            report(rule, `${relFile} imports plugin source "${specifier}" directly across the host boundary.`);
          }
        }
      }

      if ([...HEADLESS_CORES, "storage"].some(name => relFile.startsWith("packages/" + name + "/src/"))) {
        const code = executableCodeOnly(source);
        if (/\b(?:listWebChat|markWebChat|handleWebChat)[A-Za-z0-9_]*\b/.test(code)) {
          report(
            rule,
            `${relFile} defines or calls a WebChat-specific method; core package APIs must be parameterized by generic channel_id.`,
          );
        }
      }
    }
  }
}

let verification;

const STATEFUL_STRATIFIED_PACKAGES = [
  "extension-core",
  "agent-core",
  "agent-runtime",
  "perception-core",
  "cognition-core",
  "expression-core",
  "storage",
  "gateway",
];

async function verifyDomainAndAuthorBoundaries(workspacePackages) {
  const rule = "Invariant 8: domain ownership, clean-slate v1 purity, and bidirectional public author contracts";
  const domainTerms = /COMPANION_HOMEOSTASIS_DESCRIPTORS|theatrical_subtext|W1FastDialogueWorker|LorebookMatcher|digitalLifeDialogueProfile|drive_social_longing|romantic_partner|vtuber_partner|gapMoeIntensity|钻进被窝|builtin\.lorebook-contributor/;
  const legacyShimTerms = /legacySeedDigests|D2_HOMEOSTASIS_AFFECT|legacyToolContract|legacy_unknown|migrateLegacyAffect|agentToolDefinitionFacet/;
  const ownerFacets = new Map();
  const sdkFacets = new Map();
  const sdkExportsHost = /export\s+\*\s+from\s+["']@kernelbrand\/extension-core["']/.test(
    await readFile(path.join(repoRoot, "packages/sdk/src/index.ts"), "utf8"));
  const productionTs = file => file.endsWith(".ts") && !file.endsWith(".test.ts");
  for (const name of workspacePackages) {
    const directory = path.join(repoRoot, "packages", name, "src");
    for (const file of await walkFiles(directory, { include: productionTs })) {
      const source = await readFile(file, "utf8");
      const stripped = stripComments(source);
      if (legacyShimTerms.test(stripped)) {
        report(rule, relativePath(file) + " retains a forbidden Clean-Slate V1 legacy shim or deprecated facet.");
      }
      if (name !== "sdk" && name !== "protocol" && domainTerms.test(stripped)) {
        report(rule, relativePath(file) + " embeds a digital-life strategy or companion preset in a neutral package.");
      }
      for (const specifier of moduleSpecifiers(source, file)) {
        if (!specifier.startsWith(".")) continue;
        const target = relativePath(path.resolve(path.dirname(file), specifier));
        if (target.startsWith("apps/") || target.startsWith("plugins/")) {
          report(rule, relativePath(file) + " imports application or plugin code via " + specifier);
        }
      }
      if (name === "extension-core" && relativePath(file).startsWith("packages/extension-core/src/kernel/") &&
          /\b(?:consoleNavigation|ConsoleNavigationItem)\b/.test(stripped)) {
        report(rule, relativePath(file) + " embeds Console UI navigation contracts inside L0 extension-core/kernel.");
      }
      if (HEADLESS_CORES.includes(name) || name === "sdk") {
        for (const [point, identity] of facetDeclarations(file, source)) {
          (name === "sdk" ? sdkFacets : ownerFacets).set(point, identity);
          if (name === "extension-core" && sdkExportsHost) sdkFacets.set(point, identity);
        }
      }
    }
  }
  for (const [name, identity] of ownerFacets) {
    if (sdkFacets.get(name) !== identity) report(rule, name + " must have the same SDK and core contract.");
  }
  const hostUiSdkFacets = new Set([
    "channelBridgeFacet",
    "consoleSurfaceFacet",
    "consoleUiSlotFacet",
    "consoleConfigSchemaFacet",
  ]);
  for (const [name, identity] of sdkFacets) {
    if (hostUiSdkFacets.has(name)) continue;
    if (ownerFacets.get(name) !== identity) {
      report(rule, name + " is exported by @kernelbrand/sdk without a matching 1:1 owner core FacetPoint.");
    }
  }
  for (const file of await walkFiles(path.join(repoRoot, "apps", "daemon", "src"), { include: productionTs })) {
    const stripped = stripComments(await readFile(file, "utf8"));
    if (/["']builtin\.lorebook-contributor["']/.test(stripped)) {
      report(rule, relativePath(file) + " selects a context contributor by package ID.");
    }
    if (legacyShimTerms.test(stripped)) {
      report(rule, relativePath(file) + " retains a forbidden Clean-Slate V1 legacy shim.");
    }
  }
}

async function verifyTwoTierMicrokernelStratification() {
  const rule = "Invariant 9: two-tier microkernel stratification (kernel <- subsystems)";
  for (const name of STATEFUL_STRATIFIED_PACKAGES) {
    const pkgRoot = path.join(repoRoot, "packages", name);
    const pkgJsonPath = path.join(pkgRoot, "package.json");
    const pkgJson = await readJson(pkgJsonPath, rule);
    const exportsMap = pkgJson?.exports;
    if (!exportsMap || typeof exportsMap !== "object" || !exportsMap["."] || !exportsMap["./kernel"] || !exportsMap["./subsystems"]) {
      report(rule, `${relativePath(pkgJsonPath)} must expose ".", "./kernel", and "./subsystems" subpath exports.`);
    }
    const kernelDir = path.join(pkgRoot, "src", "kernel");
    const subsystemsDir = path.join(pkgRoot, "src", "subsystems");
    if (!(await pathInfo(path.join(kernelDir, "index.ts")))?.isFile()) {
      report(rule, `packages/${name}/src/kernel/index.ts is missing.`);
    }
    if (!(await pathInfo(path.join(subsystemsDir, "index.ts")))?.isFile()) {
      report(rule, `packages/${name}/src/subsystems/index.ts is missing.`);
    }
    const kernelFiles = await walkFiles(kernelDir, {
      include: (filePath) => SOURCE_EXTENSIONS.has(path.extname(filePath)),
    });
    for (const filePath of kernelFiles) {
      const source = await readFile(filePath, "utf8");
      for (const specifier of moduleSpecifiers(source, filePath)) {
        if (specifier === `@kernelbrand/${name}/subsystems` || specifier.startsWith(`@kernelbrand/${name}/subsystems/`)) {
          report(rule, `${relativePath(filePath)} imports L1 subsystems package "${specifier}" from L0 kernel.`);
          continue;
        }
        if (!specifier.startsWith(".")) continue;
        const resolved = path.resolve(path.dirname(filePath), specifier.replace(/[?#].*$/, "").replaceAll("\\", path.sep));
        const relToSubsystems = path.relative(subsystemsDir, resolved);
        if (relToSubsystems === "" || (!relToSubsystems.startsWith("..") && !path.isAbsolute(relToSubsystems))) {
          report(rule, `${relativePath(filePath)} imports L1 subsystems module "${specifier}" from L0 kernel.`);
        }
      }
    }
  }
}

async function verifyBehaviorOwnership() {
  const rule = "Invariant 13: behavior ownership";
  const modelProviders = "packages/model-providers/";
  const console = "apps/console/";
  const directory = path.join(repoRoot, modelProviders);
  const modelManifestPath = path.join(directory, "package.json");
  const modelManifest = await readJson(modelManifestPath, rule);
  function checkSdk(specifier, file) {
    if (isModelSdkSpecifier(specifier) && !file.startsWith(modelProviders)) {
      report(rule, `${file} uses "${specifier}" outside ${modelProviders.slice(0, -1)}.`);
    }
  }
  const manifestPaths = [path.join(repoRoot, "package.json")];
  for (const dir of ["apps", "packages", "plugins"]) {
    const files = await walkFiles(path.join(repoRoot, dir), {
      include: file => path.basename(file) === "package.json" || SOURCE_EXTENSIONS.has(path.extname(file))
    });
    for (const file of files) {
      if (path.basename(file) === "package.json") {
        manifestPaths.push(file);
        continue;
      }
      const rel = relativePath(file);
      const source = await readFile(file, "utf8");
      const production = !/\.(?:spec|test)\./u.test(file);
      for (const specifier of moduleSpecifiers(source, file)) {
        checkSdk(specifier, rel);
        if (rel.startsWith(modelProviders)) {
          const issue = modelProvidersImportViolation(directory, file, specifier, modelManifest, production && rel.startsWith(modelProviders + "src/"));
          if (issue) report(rule, `${rel} ${issue}.`);
        }
        if (!rel.startsWith(console)) continue;
        const relativeImport = specifier.startsWith(".")
          ? relativePath(path.resolve(path.dirname(file), specifier.replaceAll("\\", path.sep)))
          : "";
        if ((matchesPackage(specifier, "@kernelbrand/model-providers") && specifier !== "@kernelbrand/model-providers/metadata") ||
          relativeImport.startsWith(modelProviders)) {
          report(rule, `${rel} must consume @kernelbrand/model-providers through its ./metadata export.`);
        }
      }
      if (production) {
        for (const finding of findOwnershipViolations(rel, source)) report(rule, rel + " " + finding);
      }
    }
  }
  for (const file of manifestPaths) {
    const manifest = file === modelManifestPath ? modelManifest : await readJson(file, rule);
    for (const dependency of dependencyEntries(manifest)) {
      if (!dependency.invalid) checkSdk(dependency.name, relativePath(file));
    }
  }
  for (const issue of modelProvidersManifestViolations(modelManifest)) {
    report(rule, `${modelProviders}package.json ${issue}.`);
  }
  for (const issue of await checkModelMetadataGraph(directory, modelManifest)) {
    report(rule, modelProviders + issue);
  }
}

export function verifyArchitectureBoundaries() {
  verification ??= (async () => {
    const workspacePackages = await verifyPackageLayout();
    await verifyProtocolBoundaries();
    await verifyPluginBoundaries(workspacePackages);
    await verifyWorkspaceDependencies(workspacePackages);
    await verifyDesignSystemModularity();
    await verifyNoStaticSchemas();
    await verifyHostZeroPluginPollution();
    await verifyDomainAndAuthorBoundaries(workspacePackages);
    await verifyTwoTierMicrokernelStratification();
    await verifyZeroLegacyAndCompanionSymbols();
    await verifySingleRuntimeSpine();
    await verifyFullModalityAndFacetSymmetry();
    await verifyBehaviorOwnership();
    return Object.freeze([...violations]);
  })();
  return verification;
}

async function verifyZeroLegacyAndCompanionSymbols() {
  const rule = "Invariant 10: zero Clean-Slate V2 legacy or companion symbols in packages and daemon";
  const scanRoots = [path.join(repoRoot, "packages"), path.join(repoRoot, "apps", "daemon")];
  const codeAndConfigExts = new Set([".ts", ".tsx", ".js", ".mjs", ".json"]);
  const forbiddenPatterns = [
    { label: "SoulArchive", regex: /\bSoulArchive[A-Za-z0-9_]*\b/u },
    { label: "soul_id", regex: /\bsoul_id\b/u },
    { label: ".soul archive suffix", regex: /\.soul(?![a-z0-9_])/iu },
    { label: "tsundere_irony", regex: /\btsundere_irony\b/u },
    { label: "catchphrases", regex: /\bcatchphrases\b/u },
    { label: "drowsyDowngraded", regex: /\bdrowsyDowngraded\b/u },
    { label: "MetabolicRegionRouter", regex: /\bMetabolicRegionRouter\b/u },
    { label: "instant_valence", regex: /\binstant_valence\b/u },
    { label: "topic_taboo_seal", regex: /\btopic_taboo_seal\b/u },
    { label: "sb243", regex: /\bsb243\b/iu }
  ];

  for (const scanRoot of scanRoots) {
    const files = await walkFiles(scanRoot, {
      include: (filePath) => codeAndConfigExts.has(path.extname(filePath))
    });
    for (const filePath of files) {
      const raw = await readFile(filePath, "utf8");
      const content = path.extname(filePath) === ".json" ? raw : stripComments(raw);
      for (const { label, regex } of forbiddenPatterns) {
        if (regex.test(content)) {
          report(rule, `${relativePath(filePath)} contains forbidden legacy or companion symbol (${label}).`);
        }
      }
    }
  }
}

async function verifySingleRuntimeSpine() {
  const rule = "Invariant 11: single ComposedAgentRuntime spine in apps/daemon";
  const daemonRoot = path.join(repoRoot, "apps", "daemon");
  const files = await walkFiles(daemonRoot, {
    include: (filePath) =>
      SOURCE_EXTENSIONS.has(path.extname(filePath)) &&
      !/\.(?:test|spec)\.[cm]?[jt]sx?$/iu.test(filePath)
  });
  const forbiddenTurnCalls = new Set(["runAgentTurn", "runKernelAgentTurn"]);
  const forbiddenConstructors = new Set([
    "AgentCoreRuntime",
    "KernelAgentRuntime",
    "ObservationNormalizer",
    "BlackboardCompiler",
    "RealizerVocabularyNegotiator"
  ]);

  for (const filePath of files) {
    const source = await readFile(filePath, "utf8");
    const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true);
    const rel = relativePath(filePath);

    const visit = (node) => {
      if (ts.isImportSpecifier(node)) {
        const importedName = (node.propertyName ?? node.name).text;
        if (forbiddenTurnCalls.has(importedName)) {
          report(rule, `${rel} imports forbidden low-level turn loop "${importedName}"; route through ComposedAgentRuntime.`);
        }
      } else if (ts.isCallExpression(node)) {
        const expr = node.expression;
        const callee = ts.isIdentifier(expr)
          ? expr.text
          : ts.isPropertyAccessExpression(expr)
            ? expr.name.text
            : undefined;
        if (callee && forbiddenTurnCalls.has(callee)) {
          report(rule, `${rel} calls "${callee}()" directly; route through ComposedAgentRuntime.`);
        }
      } else if (ts.isNewExpression(node)) {
        const expr = node.expression;
        const ctor = ts.isIdentifier(expr)
          ? expr.text
          : ts.isPropertyAccessExpression(expr)
            ? expr.name.text
            : undefined;
        if (ctor && forbiddenConstructors.has(ctor)) {
          report(rule, `${rel} instantiates "new ${ctor}(...)" directly; compose via createUniversalAgent() instead.`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
}

async function verifyFullModalityAndFacetSymmetry() {
  const rule = "Invariant 12: full 5-modality & agent-core/sdk 1:1 FacetPoint symmetry";
  const requiredFacets = [
    "agentModelAdapterFacet",
    "agentTranscriptionAdapterFacet",
    "agentSpeechAdapterFacet",
    "agentEmbeddingAdapterFacet",
    "agentImageGenerationAdapterFacet",
    "agentContextCompactorFacet",
    "agentToolProviderFacet",
    "agentSkillManualFacet",
    "agentSubagentProfileFacet",
    "perceptionFilterFacet",
    "perceptionTransducerFacet",
    "perceptionExtractorFacet",
    "cognitionContextContributorFacet",
    "cognitionMemoryProviderFacet",
    "cognitionAttentionArbitratorFacet",
    "expressionRealizerFacet",
    "expressionMediaTranscoderFacet"
  ];
  const productionTs = (file) => file.endsWith(".ts") && !file.endsWith(".test.ts");
  const ownerFacets = new Map();
  const sdkFacets = new Map();

  for (const name of [...HEADLESS_CORES, "sdk"]) {
    const dir = path.join(repoRoot, "packages", name, "src");
    for (const file of await walkFiles(dir, { include: productionTs })) {
      const source = await readFile(file, "utf8");
      for (const [point, identity] of facetDeclarations(file, source)) {
        (name === "sdk" ? sdkFacets : ownerFacets).set(point, identity);
      }
    }
  }

  for (const facetName of requiredFacets) {
    if (!ownerFacets.has(facetName)) {
      report(rule, `Required FacetPoint "${facetName}" is missing from headless owner cores.`);
      continue;
    }
    if (!sdkFacets.has(facetName)) {
      report(rule, `Required FacetPoint "${facetName}" is missing from @kernelbrand/sdk.`);
      continue;
    }
    if (ownerFacets.get(facetName) !== sdkFacets.get(facetName)) {
      report(rule, `FacetPoint "${facetName}" contract diverges between owner core and @kernelbrand/sdk.`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const result = await verifyArchitectureBoundaries();
  if (result.length > 0) {
    console.error(`Architecture boundary verification failed with ${result.length} violation(s):`);
    for (const violation of result) console.error(`  - ${violation}`);
    process.exitCode = 1;
  } else {
    console.log("Architecture boundary verification passed: all 13 invariants hold.");
  }
}
