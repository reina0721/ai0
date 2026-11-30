import type { ExtensionCoreHost, ExtensionPackageDefinition, PackageConfig } from "@kernelbrand/extension-core";
import { KernelBrandExtensionManifestSchema, type KernelBrandExtensionManifest } from "@kernelbrand/protocol";
import {
  mountCarrierProjections,
  resolveEffectiveSkillProjections,
  type MountCarrierProjectionsOptions
} from "./carrier-projections.js";
import { discoverDirectorySkills, preferSkillRecords, type DirectorySkillOptions } from "./skill-files.js";

export interface HeadlessLoaderOptions extends DirectorySkillOptions {
  readonly pluginDirs?: readonly string[];
  readonly configByPackageId?: Readonly<Record<string, PackageConfig>>;
  readonly enableByDefault?: boolean;
  readonly carrierOptions?: MountCarrierProjectionsOptions;
}

export interface HeadlessLoadReport {
  readonly mountedPackageIds: readonly string[];
  readonly disabledPackageIds: readonly string[];
  readonly errors: readonly { location: string; error: string }[];
}

const installedSkills = new WeakMap<ExtensionCoreHost, Map<string, string>>();

export function refreshHeadlessSkills(host: ExtensionCoreHost, options: HeadlessLoaderOptions): HeadlessLoadReport {
  const mountedPackageIds: string[] = [];
  const disabledPackageIds: string[] = [];
  const errors: Array<{ location: string; error: string }> = [];
  const records = preferSkillRecords(discoverDirectorySkills(options, errors));
  const previous = installedSkills.get(host) ?? new Map();
  installedSkills.set(host, previous);
  const signatures = new Map(records.map(record => [record.id, JSON.stringify([
    record.filePath, record.documentDigest, record.originTrust
  ])]));
  for (const [id, signature] of previous) {
    if (signatures.get(id) === signature) continue;
    host.unmountPackage(id);
    previous.delete(id);
  }
  for (const skill of records) {
    const id = skill.id;
    if (host.getPackage(id)) continue;
    try {
      const projections = [...resolveEffectiveSkillProjections(skill)];
      if (!projections.length) continue;
      const manifest = KernelBrandExtensionManifestSchema.parse({
        manifest_version: "2.0.0",
        extension_id: id,
        display_name: skill.displayName,
        description: skill.description,
        version: "1.0.0",
        author: "local-skill",
        carrier_kind: "markdown_skill_manual",
        default_enabled: true,
        facets: [...new Set(projections.map(route => route.facet))],
        projections,
        permissions: {
          read_blackboard_domains: [],
          propose_mutation_domains: !skill.workspaceRoot && skill.crystallizeAsEpisodicMemory ? ["D3_MEMORY_PROJECTION"] : [],
          max_audience_scope: skill.maxAudienceScope,
          network_access: false
        }
      });
      host.mountPackage({
        manifest,
        activate(scope) {
          const issues = mountCarrierProjections(scope, manifest, { kind: "skill", skill }, options.carrierOptions);
          if (issues.length > 0) throw new Error(issues.join("; "));
        }
      }, options.configByPackageId?.[id] ?? {});
      previous.set(id, signatures.get(id)!);
      if (options.enableByDefault === false) {
        host.setPackageEnabled(id, false);
        disabledPackageIds.push(id);
      } else mountedPackageIds.push(id);
    } catch (error) {
      errors.push({ location: skill.filePath, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { mountedPackageIds, disabledPackageIds, errors };
}

function getNodeBuiltins() {
  const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
  if (typeof proc?.getBuiltinModule !== "function") {
    throw new Error("discoverAndMountExtensions requires a Node.js >= 22.3 host environment");
  }
  const fs = proc.getBuiltinModule("node:fs") as typeof import("node:fs");
  const path = proc.getBuiltinModule("node:path") as typeof import("node:path");
  const url = proc.getBuiltinModule("node:url") as typeof import("node:url");
  return { fs, path, url };
}

function isPackageDefinition(candidate: unknown): candidate is ExtensionPackageDefinition {
  return (
    candidate !== null &&
    typeof candidate === "object" &&
    "manifest" in candidate &&
    typeof (candidate as ExtensionPackageDefinition).manifest === "object"
  );
}

/**
 * Headless extension and SKILL.md directory discovery & loader.
 * Scans plugin directories (`kernelbrand.extension.json`) and skill directories (`SKILL.md`)
 * and mounts them directly onto an `ExtensionCoreHost` without requiring `apps/daemon`.
 */
export async function discoverAndMountExtensions(
  host: ExtensionCoreHost,
  options: HeadlessLoaderOptions = {}
): Promise<HeadlessLoadReport> {
  const { fs, path, url } = getNodeBuiltins();
  const collectFilesNamed = (rootDir: string, targetName: string, maxDepth = 4): string[] => {
    if (!fs.existsSync(rootDir) || !fs.statSync(rootDir).isDirectory()) return [];
    const found: string[] = [];
    const walk = (dir: string, depth: number) => {
      if (depth > maxDepth) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist") continue;
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(fullPath, depth + 1);
        } else if (entry.isFile() && entry.name === targetName) {
          found.push(fullPath);
        }
      }
    };
    walk(path.resolve(rootDir), 0);
    return found.sort((a, b) => a.localeCompare(b));
  };

  const mountedPackageIds: string[] = [];
  const disabledPackageIds: string[] = [];
  const errors: Array<{ location: string; error: string }> = [];

  for (const pluginDir of options.pluginDirs ?? []) {
    for (const manifestPath of collectFilesNamed(pluginDir, "kernelbrand.extension.json")) {
      try {
        const rawJson = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as unknown;
        const manifest: KernelBrandExtensionManifest = KernelBrandExtensionManifestSchema.parse(rawJson);
        if (host.getPackage(manifest.extension_id)) continue;

        let definition: ExtensionPackageDefinition;
        if (manifest.carrier_kind === "native_code_plugin" && manifest.entry) {
          const pluginRoot = path.dirname(manifestPath);
          const candidateDist = path.resolve(pluginRoot, manifest.entry);
          const candidateSrc = path.resolve(
            pluginRoot,
            manifest.entry.replace(/^\.?\/?dist\//u, "src/").replace(/\.js$/u, ".ts")
          );
          const entryFile = fs.existsSync(candidateDist)
            ? candidateDist
            : fs.existsSync(candidateSrc)
              ? candidateSrc
              : undefined;
          if (!entryFile) {
            throw new Error(`Plugin entry not found for ${manifest.extension_id}: ${manifest.entry}`);
          }
          const href = url.pathToFileURL(entryFile).href;
          const imported = (await import(/* @vite-ignore */ href)) as Record<string, unknown>;
          const exported =
            imported.default ??
            Object.values(imported).find((item) => isPackageDefinition(item));
          if (!isPackageDefinition(exported)) {
            throw new Error(`Module ${entryFile} did not export an ExtensionPackageDefinition`);
          }
          definition = exported;
        } else {
          definition = {
            manifest,
            activate(scope) {
              const routeErrors = mountCarrierProjections(scope, manifest, undefined, options.carrierOptions);
              if (routeErrors.length > 0) {
                throw new Error(routeErrors.join("; "));
              }
            }
          };
        }

        const initialConfig = options.configByPackageId?.[manifest.extension_id] ?? {};
        host.mountPackage(definition, initialConfig);
        const shouldEnable =
          options.enableByDefault !== undefined
            ? options.enableByDefault
            : manifest.default_enabled !== false;
        if (!shouldEnable) {
          host.setPackageEnabled(manifest.extension_id, false);
          disabledPackageIds.push(manifest.extension_id);
        } else {
          mountedPackageIds.push(manifest.extension_id);
        }
      } catch (error) {
        errors.push({
          location: manifestPath,
          error: error instanceof Error ? error.message : String(error)
        });
      }
    }
  }

  const skills = refreshHeadlessSkills(host, options);
  mountedPackageIds.push(...skills.mountedPackageIds);
  disabledPackageIds.push(...skills.disabledPackageIds);
  errors.push(...skills.errors);
  return {
    mountedPackageIds,
    disabledPackageIds,
    errors
  };
}
