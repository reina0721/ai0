import { listMarketCatalog } from "./plugin-market-catalog.js";
import { normalizeAssetUrl, normalizeSlot, pluginAssetPath, readPluginAsset } from "./plugin-assets.js";
import { createHash, randomUUID } from "node:crypto";
import { mountCarrierProjections, passiveConsoleSlot, resolveEffectiveSkillProjections, type ConfiguredCarriers, type CarrierOrigin, type CarrierProjectors } from "./carrier-projections.js";
import type { mcpCapabilities } from "./mcp-capabilities.js";
import { subscribePerceptionSource, type AdmittedSourceObservation } from "@kernelbrand/perception-core";
import { consoleConfigSchemaFacet, consoleSurfaceFacet, consoleUiSlotFacet, type ExtensionCoreHost, type ExtensionComposition, type ExtensionPackageDefinition } from "@kernelbrand/sdk";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync, rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { delimiter, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  KernelBrandExtensionManifestSchema, type KernelBrandExtensionManifest, type PluginConfigField,
  type PluginOrigin,
  type RuntimeConsolePage,
  type RuntimeConsoleUiSlot,
  type RuntimePluginDescriptor
} from "@kernelbrand/protocol";

import { resolveProductDataDirectory, validateDataDirectory } from "../../../scripts/data-directory.mjs";
import { loadProductConfig } from "../../../scripts/product-config.mjs";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../../", import.meta.url)));
const workspaceToolsId = "builtin.workspace-tools";
const legacyCommandTimeoutMs = 15_000;

export interface DiscoveredPlugin {
  readonly carrier?: CarrierOrigin;
  readonly manifest: KernelBrandExtensionManifest;
  readonly rootDir: string;
  readonly origin: PluginOrigin;
  readonly generation: string;
  readonly signature: string;
  readonly pages: RuntimeConsolePage[];
  readonly moduleUrls: string[];
  readonly missingAssets: string[];
  readonly uiSlots: readonly RuntimeConsoleUiSlot[];
  readonly enabled: boolean;
}

export interface PluginLoaderOptions {
  projectors?: CarrierProjectors;
  mcpTransport?: typeof mcpCapabilities;
  builtinPluginsDir?: string;
  instanceDir?: string;
  userPluginsDir?: string;
  extraPluginDirs?: readonly string[];
}

export interface InstallExternalPluginInput {
  source: "local_path" | "manifest_bundle" | "market";
  localPath?: string;
  manifest?: Record<string, unknown>;
  marketEntryId?: string;
  registryUrl?: string;
}

function sanitizePluginDirSlug(id: string): string {
  const cleaned = id
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, "-")
    .replace(/^[.-]+|[.-]+$/gu, "")
    .slice(0, 72);
  if (!cleaned || cleaned === "." || cleaned === "..") {
    throw new Error("非法的扩展目录名称");
  }
  return cleaned;
}

export function buildDefaultPluginConfig(fields?: readonly PluginConfigField[]): Record<string, unknown> {
  const defaults: Record<string, unknown> = {};
  if (!fields) return defaults;
  for (const field of fields) {
    if (field.default !== undefined) {
      defaults[field.key] = Array.isArray(field.default) ? [...field.default] : field.default;
    } else if (field.type === "bool") {
      defaults[field.key] = false;
    } else if (field.type === "int" || field.type === "float") {
      defaults[field.key] = field.min ?? 0;
    } else if (field.type === "list") {
      defaults[field.key] = [];
    } else {
      defaults[field.key] = "";
    }
  }
  return defaults;
}

function collectPluginCandidateDirs(root: string): string[] {
  if (!existsSync(root)) return [];
  const results: string[] = [];
  const entries = readdirSync(root, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  );
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const candidate = join(root, entry.name);
    if (existsSync(join(candidate, "kernelbrand.extension.json"))) {
      results.push(candidate);
      continue;
    }
    const nested = readdirSync(candidate, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    );
    for (const sub of nested) {
      if (!sub.isDirectory() || sub.name.startsWith(".") || sub.name === "node_modules") continue;
      const subDir = join(candidate, sub.name);
      if (existsSync(join(subDir, "kernelbrand.extension.json"))) {
        results.push(subDir);
      }
    }
  }
  return results;
}

export class RuntimePluginLoader {
  private configured?: ConfiguredCarriers;
  private readonly discovered = new Map<string, DiscoveredPlugin>();
  private readonly roots: Array<{ dir: string; origin: PluginOrigin }>;
  readonly userPluginsDir: string;

  private revisionValue = 0;
  private allHostsGeneration = 0;
  private readonly hostGenerations = new WeakMap<ExtensionCoreHost, Map<string, number>>();
  private readonly scopes = new Map<ExtensionCoreHost, Map<string, { generation: string; dispose(): Promise<void> }>>();
  private readonly configurations = new WeakMap<ExtensionCoreHost, Map<string, { rev: number; config: Readonly<Record<string, unknown>> }>>();
  private readonly errors = new WeakMap<ExtensionCoreHost, Map<string, string>>();

  activationError(host: ExtensionCoreHost, id: string) { return host.getPackage(id)?.lastError ?? this.errors.get(host)?.get(id); }

  generation(host: ExtensionCoreHost, id: string) {
    const plugin = this.getPlugin(id);
    const forced = this.hostGenerations.get(host)?.get(id) ?? 0;
    return plugin?.enabled
      ? `${plugin.generation}.${this.configurations.get(host)?.get(id)?.rev ?? 0}.${this.allHostsGeneration}.${forced}`
      : undefined;
  }

  getPluginConfig(host: ExtensionCoreHost, id: string): { rev: number; config: Record<string, unknown> } {
    const plugin = this.getPlugin(id);
    const defaults = buildDefaultPluginConfig(plugin?.manifest.console_contributions?.config_fields);
    const entry = this.configurations.get(host)?.get(id);
    return {
      rev: entry?.rev ?? 0,
      config: { ...defaults, ...(entry?.config ?? {}) }
    };
  }

  seedPersistedConfig(host: ExtensionCoreHost, id: string, config: Readonly<Record<string, unknown>>): void {
    const entries = this.configurations.get(host) ?? new Map();
    if (!entries.has(id)) {
      const persisted = { ...config };
      if (id === workspaceToolsId && persisted.command_default_timeout_ms === undefined) {
        persisted.command_timeout_ms ??= legacyCommandTimeoutMs;
        persisted.command_default_timeout_ms = persisted.command_timeout_ms;
      }
      entries.set(id, { rev: 0, config: persisted });
      this.configurations.set(host, entries);
    }
  }

  configure(host: ExtensionCoreHost, id: string, config: Readonly<Record<string, unknown>>, expected?: number) {
    const entries = this.configurations.get(host) ?? new Map();
    const current = entries.get(id)?.rev ?? 0;
    if (!this.getPlugin(id)) throw new Error("Extension unavailable");
    if (expected !== undefined && current !== expected) {
      throw new Error("Extension unavailable or revision conflict");
    }
    this.configurations.set(host, entries);
    const next = { ...config };
    if (id === workspaceToolsId) {
      const existing = this.getPluginConfig(host, id).config;
      next.command_timeout_ms ??= existing.command_timeout_ms;
      next.command_default_timeout_ms ??= existing.command_default_timeout_ms;
    }
    entries.set(id, { rev: current + 1, config: next });
    this.revisionValue++;
    return current + 1;
  }

  forceReload(): void;
  forceReload(id: string, host: ExtensionCoreHost): void;
  forceReload(id?: string, host?: ExtensionCoreHost): void {
    if (host && id) {
      const generations = this.hostGenerations.get(host) ?? new Map<string, number>();
      generations.set(id, (generations.get(id) ?? 0) + 1);
      this.hostGenerations.set(host, generations);
    } else {
      this.allHostsGeneration++;
    }
    this.revisionValue++;
  }

  get revision() { return this.revisionValue; }

  setInstanceDirectory(instanceDir: string): void {
    const dir = resolve(instanceDir, "plugins");
    const root = this.roots.find(item => item.origin === "instance");
    if (root?.dir === dir) return;
    if (root) root.dir = dir;
    else this.roots.splice(1, 0, { dir, origin: "instance" });
    for (const host of this.scopes.keys()) this.configurations.delete(host);
    this.forceReload();
  }

  constructor(private readonly options: PluginLoaderOptions = {}) {
    const builtinDir = resolve(options.builtinPluginsDir ?? join(REPO_ROOT, "plugins"));
    const instancePluginsDir = options.instanceDir ? resolve(join(options.instanceDir, "plugins")) : undefined;
    const envDirs = (process.env.KERNELBRAND_PLUGINS_DIR ?? "")
      .split(delimiter)
      .map((item) => item.trim())
      .filter(Boolean)
      .map((item) => resolve(item));
    this.userPluginsDir = resolve(
      options.userPluginsDir ?? join(resolveProductDataDirectory(), "user-plugins")
    );
    const extraDirs = (options.extraPluginDirs ?? []).map((item) => resolve(item));

    this.roots = [
      { dir: builtinDir, origin: "builtin" },
      ...(instancePluginsDir ? [{ dir: instancePluginsDir, origin: "instance" as const }] : []),
      { dir: this.userPluginsDir, origin: "external" },
      ...envDirs.map((dir) => ({ dir, origin: "external" as const })),
      ...extraDirs.map((dir) => ({ dir, origin: "external" as const }))
    ];

    this.reload();
  }

  reload(overrides?: ReadonlyMap<string, boolean>, carriers?: ConfiguredCarriers): void {
    this.configured = carriers ?? this.configured;
    const previous = new Map(this.discovered);
    this.discovered.clear();
    for (const { dir, origin } of this.roots) {
      for (const pluginDir of collectPluginCandidateDirs(dir)) {
        const manifestPath = join(pluginDir, "kernelbrand.extension.json");
        try {
          const parsedJson = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;

          const manifest = KernelBrandExtensionManifestSchema.parse(parsedJson);
          const missingAssets: string[] = [];
          const uiSlots = (manifest.console_contributions?.ui_slots ?? []).flatMap(slot => {
            const entry = ["contribution_module", "web_stage_module"].includes(slot.widget_type) ? slot.entry_module :
              slot.widget_type === "sandboxed_iframe_stage" ? slot.iframe_src : undefined;
            if (!entry && ["contribution_module", "web_stage_module", "sandboxed_iframe_stage"].includes(slot.widget_type)) {
              missingAssets.push(slot.slot_target + ": missing entry");
              return [];
            }
            const missing = [entry, ...(slot.style_sheets ?? [])].filter((path): path is string => !!path)
              .filter(path => !pluginAssetPath(pluginDir, path));
            missingAssets.push(...missing);
            return missing.length ? [] : [normalizeSlot(manifest.extension_id, slot)];
          });
          const modulePaths = manifest.console_contributions?.modules ?? [];
          const moduleUrls = new Set(uiSlots.flatMap(slot =>
            slot.widget_type === "contribution_module" && slot.entry_module_url ? [slot.entry_module_url] : []));
          for (const path of modulePaths) {
            if (pluginAssetPath(pluginDir, path)) moduleUrls.add(normalizeAssetUrl(manifest.extension_id, path)!);
            else missingAssets.push(path);
          }
          const pages: RuntimeConsolePage[] = [];
          for (const page of manifest.console_contributions?.pages ?? []) {
            const files = [page.entry_module, ...(page.style_sheets ?? [])];
            const missing = files.filter(file => !pluginAssetPath(pluginDir, file));
            if (missing.length) { missingAssets.push(...missing); continue; }
            pages.push({ path: page.path, title: page.title, aliases: page.aliases, channel_id: page.channel_id,
              navigation: page.navigation, entry_module_url: normalizeAssetUrl(manifest.extension_id, page.entry_module),
              style_sheet_urls: page.style_sheets?.map(file => normalizeAssetUrl(manifest.extension_id, file)!) });
          }
          for (const slot of uiSlots.filter(item => item.slot_target === "slot.channels.mounted_stage")) {
            pages.push({ path: slot.route_path ?? "/channels/stage/" + encodeURIComponent(manifest.extension_id),
              title: slot.title, channel_id: slot.channel_id ?? manifest.extension_id + ".default",
              entry_module_url: slot.entry_module_url, iframe_src_url: slot.iframe_src_url, style_sheet_urls: slot.style_sheet_urls });
          }
          const pageAssets = (manifest.console_contributions?.pages ?? []).flatMap(page => [page.entry_module, ...(page.style_sheets ?? [])]);
          if (manifest.extension_id === "kernelbrand.console" || manifest.extension_id.startsWith("carrier:") || this.discovered.has(manifest.extension_id)) continue;
          const enabled = overrides?.get(manifest.extension_id) ?? (parsedJson.default_enabled !== false);
          const signature = JSON.stringify([pluginDir, parsedJson, enabled, [...pageAssets, ...modulePaths].map(file => { const path = pluginAssetPath(pluginDir, file); return path ? statSync(path).mtimeMs : null; }), manifest.entry && pluginAssetPath(pluginDir, manifest.entry) ? statSync(pluginAssetPath(pluginDir, manifest.entry)!).mtimeMs : null, missingAssets, uiSlots.flatMap(slot =>
            [slot.entry_module, slot.iframe_src, ...(slot.style_sheets ?? [])].filter((path): path is string => !!path)
              .map(path => statSync(pluginAssetPath(pluginDir, path)!).mtimeMs))]);
          const old = previous.get(manifest.extension_id);
          const generation = old?.signature === signature ? old.generation : randomUUID();
          this.discovered.set(manifest.extension_id, {
            manifest,
            rootDir: pluginDir,
            missingAssets, pages, moduleUrls: [...moduleUrls],
            origin,
            uiSlots,
            generation, signature, enabled
          });
        } catch {
          // Isolate malformed external manifests instead of crashing daemon boot.
        }
      }
    }
    const origins: CarrierOrigin[] = [
      ...this.configured?.skills.map(skill => ({ kind: "skill" as const, skill })) ?? [],
      ...this.configured?.servers.map(server => ({ kind: "mcp" as const, server })) ?? []
    ];
    for (const carrier of origins) {
      const item = carrier.kind === "skill" ? carrier.skill : carrier.server;
      const projections = carrier.kind === "skill" ? resolveEffectiveSkillProjections(carrier.skill) : (carrier.server.projections ?? []);
      if (!projections.length) continue;
      const id = "carrier:" + carrier.kind + ":" + item.id;
      const workspaceSkill = carrier.kind === "skill" && carrier.skill.workspaceRoot !== undefined;
      const grant = workspaceSkill ? undefined : this.configured?.grants?.[id];
      const declaredScope = carrier.kind === "skill" ? carrier.skill.maxAudienceScope : "public_all";
      const ceiling = grant?.max_audience_scope ?? "only_owner";
      const audience = ceiling === "public_all" || declaredScope === ceiling
        ? declaredScope : declaredScope === "public_all" ? ceiling : "only_owner";
      const manifest = KernelBrandExtensionManifestSchema.parse({
        manifest_version: "2.0.0", extension_id: id, version: "1", author: item.id,
        display_name: carrier.kind === "skill" ? carrier.skill.displayName : carrier.server.name,
        ...(carrier.kind === "skill" ? { description: carrier.skill.description } : {}),
        carrier_kind: carrier.kind === "skill" ? "markdown_skill_manual" : "zero_code_protocol_bridge",
        facets: [...new Set(projections.map(route => route.facet))], projections: [...projections],
        permissions: { max_audience_scope: audience,
          read_blackboard_domains: grant?.read_blackboard_domains ?? [],
          propose_mutation_domains: grant?.propose_mutation_domains ?? [],
          network_access: carrier.kind === "mcp" && carrier.server.transport !== "stdio" && grant?.network_access === true }
      });
      const enabled = item.enabled && overrides?.get(id) !== false;
      const signature = createHash("sha256").update(JSON.stringify([carrier, enabled, grant])).digest("hex");
      const prior = previous.get(id);
      this.discovered.set(id, { manifest, carrier, rootDir: "", origin: carrier.kind === "skill" && carrier.skill.source === "instance_user" ? "instance" : "external",
        pages: [], moduleUrls: [], missingAssets: [], uiSlots: [], enabled, signature, generation: signature === prior?.signature ? prior.generation : randomUUID() });
    }
    if (previous.size !== this.discovered.size || this.listPlugins().some(p => previous.get(p.manifest.extension_id)?.generation !== p.generation)) this.revisionValue++;
  }

  listMarketCatalog(customRegistryUrl?: string) {
    return listMarketCatalog(this.discovered, customRegistryUrl);
  }

  async installExternalPlugin(input: InstallExternalPluginInput): Promise<DiscoveredPlugin> {
    const projectRoot = loadProductConfig().projectRoot;
    validateDataDirectory(this.userPluginsDir, projectRoot);
    const installTarget = (id: string) => {
      const dir = validateDataDirectory(join(this.userPluginsDir, sanitizePluginDirSlug(id)), projectRoot);
      const manifest = lstatSync(join(dir, "kernelbrand.extension.json"), { throwIfNoEntry: false });
      if (manifest && (!manifest.isFile() || manifest.nlink !== 1)) throw new Error("无法覆盖链接或特殊插件清单。");
      return dir;
    };
    mkdirSync(this.userPluginsDir, { recursive: true, mode: 0o700 });

    let installedId = "";

    if (input.source === "local_path") {
      const srcPath = resolve(input.localPath?.trim() ?? "");
      if (!srcPath || !existsSync(srcPath) || !statSync(srcPath).isDirectory()) {
        throw new Error("指定的本地插件目录不存在或不是文件夹");
      }
      const manifestFile = join(srcPath, "kernelbrand.extension.json");
      if (!existsSync(manifestFile)) {
        throw new Error("目标目录缺少标准清单文件 kernelbrand.extension.json");
      }
      const rawJson = JSON.parse(readFileSync(manifestFile, "utf8")) as Record<string, unknown>;
      const manifest = KernelBrandExtensionManifestSchema.parse(rawJson);
      if (manifest.extension_id === "kernelbrand.console") {
        throw new Error("禁止覆盖内置控制台标识");
      }
      const existing = this.discovered.get(manifest.extension_id);
      if (existing?.origin === "builtin") {
        throw new Error(`无法覆盖内置官方插件：${manifest.extension_id}`);
      }
      const targetDir = installTarget(manifest.extension_id);
      rmSync(targetDir, { recursive: true, force: true });
      cpSync(srcPath, targetDir, { recursive: true });
      installedId = manifest.extension_id;
    } else if (input.source === "manifest_bundle") {
      if (!input.manifest || typeof input.manifest !== "object") {
        throw new Error("请提供合法的 kernelbrand.extension.json 清单对象");
      }
      const manifest = KernelBrandExtensionManifestSchema.parse(input.manifest);
      if (manifest.extension_id === "kernelbrand.console") {
        throw new Error("禁止覆盖内置控制台标识");
      }
      const existing = this.discovered.get(manifest.extension_id);
      if (existing?.origin === "builtin") {
        throw new Error(`无法覆盖内置官方插件：${manifest.extension_id}`);
      }
      const targetDir = installTarget(manifest.extension_id);
      mkdirSync(targetDir, { recursive: true });
      writeFileSync(join(targetDir, "kernelbrand.extension.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
      installedId = manifest.extension_id;
    } else if (input.source === "market") {
      const entryId = input.marketEntryId?.trim();
      if (!entryId) throw new Error("缺少市场扩展 ID");
      const catalog = await this.listMarketCatalog(input.registryUrl);
      const entry = catalog.find((item) => item.id === entryId);
      if (!entry) throw new Error(`扩展市场中未找到扩展：${entryId}`);
      if (this.discovered.get(entry.id)?.origin === "builtin") {
        return this.discovered.get(entry.id)!;
      }
      const manifest: KernelBrandExtensionManifest = KernelBrandExtensionManifestSchema.parse({
        manifest_version: "2.0.0",
        extension_id: entry.id,
        display_name: entry.displayName,
        description: entry.description,
        version: entry.version,
        author: entry.author,
        tags: entry.tags,
        carrier_kind: entry.carrierKind,
        facets: entry.facets,
        services: entry.services,
        permissions: entry.permissions,
        ...(entry.configFields.length > 0
          ? { console_contributions: { config_fields: entry.configFields } }
          : {})
      });
      const targetDir = installTarget(manifest.extension_id);
      mkdirSync(targetDir, { recursive: true });
      writeFileSync(join(targetDir, "kernelbrand.extension.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
      installedId = manifest.extension_id;
    } else {
      throw new Error("不支持的扩展安装来源类型");
    }

    this.reload();
    const installed = this.discovered.get(installedId);
    if (!installed) {
      throw new Error(`扩展 ${installedId} 已写入磁盘但未被发现，请检查清单格式`);
    }
    this.revisionValue++;
    return installed;
  }

  uninstallExternalPlugin(extensionId: string): void {
    const plugin = this.discovered.get(extensionId);
    if (!plugin) {
      throw new Error(`未找到已安装的扩展：${extensionId}`);
    }
    if (plugin.carrier) throw new Error("Remove this carrier through its owning skill or MCP configuration");
    if (plugin.origin === "builtin") {
      throw new Error("BUILTIN_PLUGIN_PROTECTED: 内置官方插件不可卸载，仅支持停用");
    }
    const rel = relative(this.userPluginsDir, plugin.rootDir);
    if (rel.startsWith("..") || isAbsolute(rel)) {
      // Also allow uninstalling instance-scoped plugins if outside builtin
      if (plugin.origin !== "instance") {
        throw new Error("安全校验拒绝删除用户插件目录之外的路径");
      }
    }
    rmSync(plugin.rootDir, { recursive: true, force: true });
    this.discovered.delete(extensionId);
    for (const host of this.scopes.keys()) this.hostGenerations.get(host)?.delete(extensionId);
    this.revisionValue++;
  }

  listPlugins(): DiscoveredPlugin[] {
    return [...this.discovered.values()];
  }

  getPlugin(extensionId: string): DiscoveredPlugin | undefined {
    return this.discovered.get(extensionId);
  }

  uiSlotsFor(plugin: DiscoveredPlugin, host?: ExtensionCoreHost): RuntimeConsoleUiSlot[] {
    const slots = [...plugin.uiSlots];
    if (!host || !plugin.manifest.projections?.some(route => route.facet === consoleUiSlotFacet.id)) return slots;
    for (const entry of host.listFacets(consoleUiSlotFacet)) {
      if (entry.packageId !== plugin.manifest.extension_id) continue;
      for (const item of entry.implementation.slots) {
        // Executable UI entries continue through the asset and channel manifest checks at discovery.
        let slot;
        try { slot = passiveConsoleSlot(item); } catch { continue; }
        if (!slots.some(existing => existing.slot_target === slot.slot_target && existing.title === slot.title))
          slots.push(normalizeSlot(entry.packageId, slot));
      }
    }
    return slots;
  }

  private toDescriptor(
    plugin: DiscoveredPlugin,
    enabledOverrides?: ReadonlyMap<string, boolean>,
    host?: ExtensionCoreHost
  ): RuntimePluginDescriptor {
    return {
      extension_id: plugin.manifest.extension_id,
      display_name: plugin.manifest.display_name,
      ...(plugin.manifest.description ? { description: plugin.manifest.description } : {}),
      version: plugin.manifest.version,
      author: plugin.manifest.author,
      ...(plugin.manifest.tags ? { tags: plugin.manifest.tags } : {}),
      carrier_kind: plugin.manifest.carrier_kind,
      facets: plugin.manifest.facets,
      ...(plugin.manifest.services ? { services: plugin.manifest.services } : {}),
      ...(plugin.manifest.projections ? { projections: plugin.manifest.projections } : {}),
      origin: plugin.origin,
      enabled: enabledOverrides?.get(plugin.manifest.extension_id) ?? plugin.enabled,
      permissions: plugin.manifest.permissions,
      ...(plugin.manifest.console_contributions?.config_fields
        ? { config_fields: plugin.manifest.console_contributions.config_fields }
        : {}),
      ...(plugin.manifest.console_contributions?.config_schema
        ? { config_schema: plugin.manifest.console_contributions.config_schema }
        : {}),
      pages: plugin.pages,
      module_urls: plugin.moduleUrls,
      missing_assets: plugin.missingAssets,
      ui_slots: this.uiSlotsFor(plugin, host)
    };
  }

  listDescriptors(enabledOverrides?: ReadonlyMap<string, boolean>, host?: ExtensionCoreHost): RuntimePluginDescriptor[] {
    return this.listPlugins().map((plugin) => this.toDescriptor(plugin, enabledOverrides, host));
  }

  getDescriptor(
    extensionId: string,
    enabledOverrides?: ReadonlyMap<string, boolean>,
    host?: ExtensionCoreHost
  ): RuntimePluginDescriptor | undefined {
    const plugin = this.discovered.get(extensionId);
    return plugin ? this.toDescriptor(plugin, enabledOverrides, host) : undefined;
  }

  readPluginAsset(extensionId: string, requestedRelativePath: string) {
    return readPluginAsset(this.getPlugin(extensionId), requestedRelativePath);
  }

  async mountIntoHost(host: ExtensionCoreHost, composition: ExtensionComposition, policy: {
    allowMcp?: boolean; admitObservation?: (observation: AdmittedSourceObservation) => void;
    workspaceSkillRoot?: string;
  } = {}): Promise<void> {
    const preferredSkillIds = new Set<string>();
    const seenSlugs = new Set<string>();
    for (const plugin of this.discovered.values()) {
      const skill = plugin.carrier?.kind === "skill" ? plugin.carrier.skill : undefined;
      if (!skill || !plugin.enabled || seenSlugs.has(skill.slug) ||
        (skill.workspaceRoot && skill.workspaceRoot !== policy.workspaceSkillRoot)) continue;
      seenSlugs.add(skill.slug);
      preferredSkillIds.add(plugin.manifest.extension_id);
    }
    const allowedHere = (plugin: DiscoveredPlugin) =>
      plugin.carrier?.kind !== "skill" || preferredSkillIds.has(plugin.manifest.extension_id);
    const scopes = this.scopes.get(host) ?? new Map<string, { generation: string; dispose(): Promise<void> }>();
    this.scopes.set(host, scopes);
    const errors = this.errors.get(host) ?? new Map<string, string>();
    this.errors.set(host, errors);
    const cleanup = [];
    for (const [id, scope] of scopes) {
      const next = this.getPlugin(id);
      if (next?.enabled && allowedHere(next) && this.generation(host, id) === scope.generation) continue;
      errors.delete(id);
      scopes.delete(id);
      cleanup.push(scope.dispose());
    }
    if (cleanup.length) await Promise.all(cleanup);
    for (const plugin of this.discovered.values()) {
      const { manifest } = plugin;
      if (!plugin.enabled || !allowedHere(plugin) || scopes.has(manifest.extension_id)) continue;
      const generation = this.generation(host, manifest.extension_id)!;
      const settings = this.getPluginConfig(host, manifest.extension_id);
      const fiber = composition.mount(manifest.extension_id, async scope => {
        let definition: ExtensionPackageDefinition | undefined;
        if (manifest.entry) {
          const entry = pluginAssetPath(plugin.rootDir, manifest.entry);
          if (!entry) throw new Error("Missing entry " + manifest.entry);
          const url = pathToFileURL(entry);
          url.searchParams.set("generation", generation);
          definition = (await import(url.href)).default;
          if (!definition || definition.manifest?.extension_id !== manifest.extension_id) {
            throw new Error("Entry must export its extension package as default");
          }
        }
        scope.effect(() => {
          const subscriptions = new AbortController();
          const state = host.mountPackage({
            manifest,
            activate: (activation, config) => {
              let cleanup: void | (() => void) = undefined;
              if (definition?.activate) cleanup = definition.activate(activation, config);
              else {
                if (manifest.facets.includes("console.surface") && !manifest.projections?.some(p => p.facet === "console.surface")) {
                  activation.contributeFacet(consoleSurfaceFacet, { pages: plugin.pages });
                }
                if (manifest.facets.includes("console.ui_slot") && !manifest.projections?.some(p => p.facet === "console.ui_slot")) {
                  activation.contributeFacet(consoleUiSlotFacet, { slots: plugin.uiSlots });
                }
                if (manifest.facets.includes("console.config_schema")) {
                  activation.contributeFacet(consoleConfigSchemaFacet, { fields: manifest.console_contributions?.config_fields ?? [] });
                }
              }
              if (manifest.projections?.length) {
                const issues = mountCarrierProjections(activation, manifest, plugin.carrier,
                  { ...policy, projectors: this.options.projectors, transport: this.options.mcpTransport, reportReadFailure(route, failed) {
                    const issue = route.source + " -> " + route.facet + "@" + route.version + ": resource read failed";
                    const remaining = (errors.get(manifest.extension_id) ?? "").split("\n").filter(line => line && line !== issue);
                    if (failed) remaining.push(issue);
                    if (remaining.length) errors.set(manifest.extension_id, remaining.join("\n"));
                    else errors.delete(manifest.extension_id);
                  } });
                if (issues.length) errors.set(manifest.extension_id, issues.join("\n"));
              }
              return cleanup;
            }
          }, settings.config);
          if (state.lastError) errors.set(manifest.extension_id, state.lastError);
          if (policy.admitObservation && policy.allowMcp !== false && plugin.carrier?.kind === "mcp") {
            for (const uri of new Set(plugin.carrier.server.subscribedResourceUris ?? [])) {
              const source = "resource:" + uri;
              if (!manifest.projections?.some(p => p.source === source && p.facet === "perception.source" && p.version === 1)) continue;
              void subscribePerceptionSource(host, manifest.extension_id, "only_owner", subscriptions.signal, policy.admitObservation, source)
                .catch(error => { if (!subscriptions.signal.aborted) errors.set(manifest.extension_id, "Subscription unavailable: " + String(error)); });
            }
          }
          return () => { subscriptions.abort(); host.unmountPackage(manifest.extension_id); };
        });
      });
      scopes.set(manifest.extension_id, { generation, dispose: fiber.dispose });
      try { await fiber.ready(); }
      catch (error) { errors.set(manifest.extension_id, String(error)); }
    }
  }
}
