export * from "./state-observation.js";
export * from "./value-schema.js";
export * from "./mcp-pagination.js";
export * from "@kernelbrand/extension-core";
export * from "./facets.js";
export * from "./agent-facets.js";
export * from "./carrier-projections.js";
export * from "./headless-loader.js";
export * from "./skill-files.js";
export * from "./skill-markdown.js";
export * from "./peer-client.js";
import type { ExtensionPoint, ExtensionScope, ExtensionPackageDefinition } from "@kernelbrand/extension-core";

export interface ConsoleNavigationItem {
  id: string;
  label: string;
  path: string;
}

export const consoleNavigation: ExtensionPoint<ConsoleNavigationItem> = {
  owner: "kernelbrand.console",
  name: "navigation",
  version: 1,
  parse(input) {
    const item = input as Partial<ConsoleNavigationItem> | null;
    if (
      !item ||
      typeof item.id !== "string" ||
      !item.id ||
      typeof item.label !== "string" ||
      !item.label ||
      typeof item.path !== "string" ||
      !item.path.startsWith("/") ||
      item.path.startsWith("//") ||
      item.path.includes("\\")
    ) {
      throw new TypeError("Navigation requires an id, label and local route");
    }
    return { id: item.id, label: item.label, path: item.path };
  }
};
import {
  KernelBrandExtensionManifestSchema,
  type KernelBrandExtensionManifest,
  type ExtensionFacetId,
  type ThemeColorPreset,
  type VerifiableTurnTrace
} from "@kernelbrand/protocol";

export type KernelBrandStageMode = "live" | "sandbox";
export type KernelBrandStageAppearance = "light" | "dark";

/** Runtime state synchronized from the Console host to any mounted Web Channel stage. */
export interface KernelBrandChannelStageHostState {
  readonly mode: KernelBrandStageMode;
  readonly targetInstance: "live" | `sandbox:${string}`;
  readonly instanceId?: string;
  readonly personaName: string;
  readonly accentTheme: ThemeColorPreset;
  readonly appearance: KernelBrandStageAppearance;
  readonly connected: boolean;
  readonly loading: boolean;
  readonly error?: string;
  readonly protocolBasePath: string;
  readonly authToken: string;
  readonly journal?: readonly { title: string; date: string; content: string }[];
  readonly recentTraces?: readonly VerifiableTurnTrace[];
}

/** Framework-agnostic host bridge passed to mounted slot.channels.mounted_stage plugins. */
export interface KernelBrandChannelStageHostBridge {
  readonly contributions?: ExtensionScope;
  readonly extensionId: string;
  readonly channelId: string;
  getState(): KernelBrandChannelStageHostState;
  subscribe(listener: (state: KernelBrandChannelStageHostState) => void): () => void;
  showToast(message: string): void;
  retryConnection(): void;
  fetchTurnTrace(options: {
    requestId?: string;
    traceId?: string;
    mode: KernelBrandStageMode;
    signal?: AbortSignal;
  }): Promise<VerifiableTurnTrace | undefined>;
}

export type ConsolePageState = Pick<KernelBrandChannelStageHostState,
  "mode" | "targetInstance" | "instanceId" | "personaName" | "accentTheme" | "appearance" | "journal">;

export interface ConsolePageHost {
  readonly extensionId: string;
  readonly contributions: ExtensionScope;
  readonly channel?: KernelBrandChannelStageHostBridge;
  getState(): ConsolePageState;
  subscribe(listener: (state: ConsolePageState) => void): () => void;
  showToast(message: string): void;
}
export interface ConsolePageModule<TContainer = unknown> {
  mountPage(container: TContainer, host: ConsolePageHost): KernelBrandChannelStageCleanup | Promise<KernelBrandChannelStageCleanup>;
}
export type KernelBrandChannelStageCleanup = (() => void) | { unmount(): void };

export interface KernelBrandChannelStageModule<TContainer = unknown> {
  readonly extensionId?: string;
  mountChannelStage(
    container: TContainer,
    host: KernelBrandChannelStageHostBridge
  ): KernelBrandChannelStageCleanup | Promise<KernelBrandChannelStageCleanup>;
}

/** Define a dynamically mountable Web Channel stage module exported from a plugin's dist/ui bundle. */
export function defineChannelStageModule<TContainer = unknown>(
  module: KernelBrandChannelStageModule<TContainer>
): KernelBrandChannelStageModule<TContainer> {
  return module;
}

type PackageManifestInput = Omit<KernelBrandExtensionManifest, "manifest_version">;
type PackageInput = Omit<ExtensionPackageDefinition, "manifest"> & {
  manifest: PackageManifestInput;
};

export function validateExtensionManifest(manifest: unknown): KernelBrandExtensionManifest {
  return KernelBrandExtensionManifestSchema.parse(manifest);
}

export function defineExtensionPackage(definition: PackageInput): ExtensionPackageDefinition {
  return { ...definition, manifest: validateExtensionManifest({ ...definition.manifest, manifest_version: "2.0.0" }) };
}

function definePlugin(defaultFacet: ExtensionFacetId) {
  return (definition: Omit<PackageInput, "manifest"> & {
    manifest: Omit<PackageManifestInput, "facets"> & { facets?: ExtensionFacetId[] };
  }): ExtensionPackageDefinition => defineExtensionPackage({
    ...definition,
    manifest: { ...definition.manifest, facets: [...new Set([defaultFacet, ...definition.manifest.facets ?? []])] }
  });
}

export const defineChannelPlugin = definePlugin("channel.bridge");
export const definePerceptionFilterPlugin = definePlugin("perception.filter");
export const defineCognitiveOrganPlugin = definePlugin("cognition.context_contributor");
export const defineMediaPipelinePlugin = definePlugin("expression.media_transcoder");
export const defineActionSkillPlugin = definePlugin("agent.skill_manual");
