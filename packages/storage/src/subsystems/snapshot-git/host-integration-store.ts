import { sanitizeIdFragment } from "./resource-id.js";
import {
  McpServerConfigSchema,
  type HostInfrastructureConfig,
  type McpServerConfig,
  type PlatformChannelInstance
} from "@kernelbrand/protocol";
import { readHostInfrastructureConfig, writeHostInfrastructureConfig } from "./host-infrastructure-store.js";

export function upsertMcpServerConfig(
  hostDirPath: string,
  server: McpServerConfig
): HostInfrastructureConfig {
  const current = readHostInfrastructureConfig(hostDirPath);
  const validated = McpServerConfigSchema.parse(server);
  const exists = current.mcpServers.some((item) => item.id === validated.id);
  const nextServers = exists
    ? current.mcpServers.map((item) => (item.id === validated.id ? validated : item))
    : [...current.mcpServers, validated];
  return writeHostInfrastructureConfig(hostDirPath, {
    ...current,
    mcpServers: nextServers
  });
}

export function deleteMcpServerConfig(
  hostDirPath: string,
  serverId: string
): HostInfrastructureConfig {
  const current = readHostInfrastructureConfig(hostDirPath);
  return writeHostInfrastructureConfig(hostDirPath, {
    ...current,
    mcpServers: current.mcpServers.filter((item) => item.id !== serverId)
  });
}

/**
 * Parses standard AstrBot / Claude Desktop `mcpServers` JSON format:
 * `{ "mcpServers": { "github": { "command": "npx", "args": [...], "env": {...} }, "remote": { "url": "https://...", "transport": "sse" } } }`
 */
export function importMcpServersFromJson(
  hostDirPath: string,
  rawPayload: unknown
): { config: HostInfrastructureConfig; imported: McpServerConfig[] } {
  const obj =
    typeof rawPayload === "string" ? (JSON.parse(rawPayload) as unknown) : rawPayload;
  if (!obj || typeof obj !== "object") {
    throw new Error("MCP JSON 必须是有效对象");
  }
  const root = obj as Record<string, unknown>;
  const mapSource =
    root.mcpServers && typeof root.mcpServers === "object" && !Array.isArray(root.mcpServers)
      ? (root.mcpServers as Record<string, unknown>)
      : !Array.isArray(root)
        ? root
        : {};

  const imported: McpServerConfig[] = [];
  for (const [name, value] of Object.entries(mapSource)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const spec = value as Record<string, unknown>;
    const url = typeof spec.url === "string" ? spec.url.trim() : "";
    const command = typeof spec.command === "string" ? spec.command.trim() : "";
    const rawTransport = typeof spec.transport === "string" ? spec.transport.toLowerCase() : typeof spec.type === "string" ? spec.type.toLowerCase() : "";
    const transport: McpServerConfig["transport"] =
      rawTransport === "sse"
        ? "sse"
        : rawTransport === "streamable_http" || rawTransport === "http" || rawTransport === "streamable-http"
          ? "streamable_http"
          : url && !command
            ? "streamable_http"
            : "stdio";

    const args = Array.isArray(spec.args) ? spec.args.map((a) => String(a)) : [];
    const env: Record<string, string> = {};
    if (spec.env && typeof spec.env === "object" && !Array.isArray(spec.env)) {
      for (const [k, v] of Object.entries(spec.env as Record<string, unknown>)) {
        env[k] = String(v);
      }
    }
    const headers: Record<string, string> = {};
    if (spec.headers && typeof spec.headers === "object" && !Array.isArray(spec.headers)) {
      for (const [k, v] of Object.entries(spec.headers as Record<string, unknown>)) {
        headers[k] = String(v);
      }
    }

    const server = McpServerConfigSchema.parse({
      id: `mcp_${sanitizeIdFragment(name)}`,
      projections: spec.projections,
      name,
      description: typeof spec.description === "string" ? spec.description : "",
      transport,
      command,
      args,
      env,
      url,
      headers,
      timeoutMs: typeof spec.timeoutMs === "number" ? spec.timeoutMs : 15000,
      enabled: spec.disabled === true ? false : spec.enabled !== false,
      status: "untested",
      discoveredTools: []
    });
    imported.push(server);
  }

  if (imported.length === 0) {
    throw new Error("未在 JSON 中找到有效的 MCP 服务器条目（期望 mcpServers 对象）");
  }

  const current = readHostInfrastructureConfig(hostDirPath);
  const merged = [...current.mcpServers];
  for (const item of imported) {
    const idx = merged.findIndex((existing) => existing.id === item.id);
    if (idx >= 0) {
      merged[idx] = { ...merged[idx]!, ...item };
    } else {
      merged.push(item);
    }
  }
  const config = writeHostInfrastructureConfig(hostDirPath, {
    ...current,
    mcpServers: merged
  });
  return { config, imported };
}

// ---------------------------------------------------------------------------
// Platform Channels CRUD
// ---------------------------------------------------------------------------

export function upsertPlatformChannelInstance(
  hostDirPath: string,
  platform: PlatformChannelInstance
): HostInfrastructureConfig {
  const current = readHostInfrastructureConfig(hostDirPath);
  const exists = current.platforms.some((item) => item.id === platform.id);
  const nextPlatforms = exists
    ? current.platforms.map((item) => (item.id === platform.id ? platform : item))
    : [...current.platforms, platform];
  return writeHostInfrastructureConfig(hostDirPath, { ...current, platforms: nextPlatforms });
}

export function deletePlatformChannelInstance(
  hostDirPath: string,
  platformId: string
): HostInfrastructureConfig {
  const current = readHostInfrastructureConfig(hostDirPath);
  return writeHostInfrastructureConfig(hostDirPath, {
    ...current,
    platforms: current.platforms.filter((item) => item.id !== platformId)
  });
}
