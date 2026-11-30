export * from "./state-observation.js";
export * from "./value-schema.js";
export * from "./mcp-pagination.js";
export * from "@ai0/extension-core";
export * from "./facets.js";
export * from "./agent-facets.js";
export * from "./carrier-projections.js";
export * from "./headless-loader.js";
export * from "./skill-files.js";
export * from "./skill-markdown.js";
export * from "./peer-client.js";
import type { ExtensionPoint, ExtensionScope, ExtensionPackageDefinition } from "@ai0/extension-core";

export interface ConsoleNavigationItem {
  id: string;
  label: string;
  path: string;
}

export const consoleNavigation: ExtensionPoint<ConsoleNavigationItem> = {
  owner: "ai0.console",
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
  Ai0ExtensionManifestSchema,
  type Ai0ExtensionManifest,
  type ExtensionFacetId,
  type ThemeColorPreset,
  type VerifiableTurnTrace
} from "@ai0/protocol";

export type Ai0StageMode = "live" | "sandbox";
export type Ai0StageAppearance = "light" | "dark";

/** Runtime state synchronized from the Console host to any mounted Web Channel stage. */
export interface Ai0ChannelStageHostState {
  readonly mode: Ai0StageMode;
  readonly targetInstance: "live" | `sandbox:${string}`;
  readonly instanceId?: string;
  readonly personaName: string;
  readonly accentTheme: ThemeColorPreset;
  readonly appearance: Ai0StageAppearance;
  readonly connected: boolean;
  readonly loading: boolean;
  readonly error?: string;
  readonly protocolBasePath: string;
  readonly authToken: string;
  readonly journal?: readonly { title: string; date: string; content: string }[];
  readonly recentTraces?: readonly VerifiableTurnTrace[];
}

/** Framework-agnostic host bridge passed to mounted slot.channels.mounted_stage plugins. */
export interface Ai0ChannelStageHostBridge {
  readonly contributions?: ExtensionScope;
  readonly extensionId: string;
  readonly channelId: string;
  getState(): Ai0ChannelStageHostState;
  subscribe(listener: (state: Ai0ChannelStageHostState) => void): () => void;
  showToast(message: string): void;
  retryConnection(): void;
  fetchTurnTrace(options: {
    requestId?: string;
    traceId?: string;
    mode: Ai0StageMode;
    signal?: AbortSignal;
  }): Promise<VerifiableTurnTrace | undefined>;
}

export type ConsolePageState = Pick<Ai0ChannelStageHostState,
  "mode" | "targetInstance" | "instanceId" | "personaName" | "accentTheme" | "appearance" | "journal">;

export interface ConsolePageHost {
  readonly extensionId: string;
  readonly contributions: ExtensionScope;
  readonly channel?: Ai0ChannelStageHostBridge;
  getState(): ConsolePageState;
  subscribe(listener: (state: ConsolePageState) => void): () => void;
  showToast(message: string): void;
}
export interface ConsolePageModule<TContainer = unknown> {
  mountPage(container: TContainer, host: ConsolePageHost): Ai0ChannelStageCleanup | Promise<Ai0ChannelStageCleanup>;
}
export type Ai0ChannelStageCleanup = (() => void) | { unmount(): void };

export interface Ai0ChannelStageModule<TContainer = unknown> {
  readonly extensionId?: string;
  mountChannelStage(
    container: TContainer,
    host: Ai0ChannelStageHostBridge
  ): Ai0ChannelStageCleanup | Promise<Ai0ChannelStageCleanup>;
}

/** Define a dynamically mountable Web Channel stage module exported from a plugin's dist/ui bundle. */
export function defineChannelStageModule<TContainer = unknown>(
  module: Ai0ChannelStageModule<TContainer>
): Ai0ChannelStageModule<TContainer> {
  return module;
}

type PackageManifestInput = Omit<Ai0ExtensionManifest, "manifest_version">;
type PackageInput = Omit<ExtensionPackageDefinition, "manifest"> & {
  manifest: PackageManifestInput;
};

export function validateExtensionManifest(manifest: unknown): Ai0ExtensionManifest {
  return Ai0ExtensionManifestSchema.parse(manifest);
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
