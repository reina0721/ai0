import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { extname, isAbsolute, relative, resolve } from "node:path";
import type { ConsoleUiSlotContribution, RuntimeConsoleUiSlot } from "@kernelbrand/protocol";
import type { DiscoveredPlugin } from "./plugin-loader.js";

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm"
};

export interface PluginAssetPayload {
  readonly content: Buffer;
  readonly contentType: string;
  readonly filePath: string;
}

function stripLeadingRelative(input: string): string {
  return input.replace(/^\.\/+/, "").replace(/^\/+/, "");
}

export function normalizeAssetUrl(extensionId: string, assetPath?: string): string | undefined {
  if (!assetPath) return undefined;
  const cleaned = stripLeadingRelative(assetPath);
  if (!cleaned || cleaned.includes("..")) return undefined;
  const encodedSegments = cleaned
    .split("/")
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `/api/plugins/${encodeURIComponent(extensionId)}/assets/${encodedSegments}`;
}

export function normalizeSlot(
  extensionId: string,
  slot: ConsoleUiSlotContribution
): RuntimeConsoleUiSlot {
  const entryModuleUrl = normalizeAssetUrl(extensionId, slot.entry_module);
  const styleSheetUrls = slot.style_sheets
    ?.map((item) => normalizeAssetUrl(extensionId, item))
    .filter((item): item is string => Boolean(item));
  const iframeSrcUrl = normalizeAssetUrl(extensionId, slot.iframe_src);

  return {
    ...slot,
    ...(entryModuleUrl ? { entry_module_url: entryModuleUrl } : {}),
    ...(styleSheetUrls && styleSheetUrls.length > 0 ? { style_sheet_urls: styleSheetUrls } : {}),
    ...(iframeSrcUrl ? { iframe_src_url: iframeSrcUrl } : {})
  };
}

export function pluginAssetPath(rootDir: string, requestedRelativePath: string): string | undefined {
  const normalized = stripLeadingRelative(requestedRelativePath).replaceAll("\\", "/");
  if (!normalized || normalized.includes("\0") || normalized.includes("..")) return undefined;

  const allowedRoot = resolve(rootDir, "dist");
  const targetPath = normalized.startsWith("dist/")
    ? resolve(rootDir, normalized)
    : resolve(allowedRoot, normalized);
  const rel = relative(allowedRoot, targetPath);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return undefined;
  if (!existsSync(targetPath)) return undefined;

  const physicalRoot = resolve(realpathSync(rootDir), "dist");
  const physical = relative(physicalRoot, realpathSync(targetPath));
  if (physical.startsWith("..") || isAbsolute(physical)) return undefined;
  const info = statSync(targetPath);
  if (!info.isFile()) return undefined;
  return targetPath;
}

export function readPluginAsset(plugin: DiscoveredPlugin | undefined, requestedRelativePath: string): PluginAssetPayload | undefined {
  if (!plugin || plugin.carrier) return undefined;
  const targetPath = pluginAssetPath(plugin.rootDir, requestedRelativePath);
  if (!targetPath) return undefined;
  const contentType = CONTENT_TYPES[extname(targetPath).toLowerCase()] ?? "application/octet-stream";
  return {
    content: readFileSync(targetPath),
    contentType,
    filePath: targetPath
  };
}

