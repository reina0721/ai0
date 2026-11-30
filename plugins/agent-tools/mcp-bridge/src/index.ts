import { isIP } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import type { AgentToolDefinition, KernelBrandExtensionManifest } from "@kernelbrand/protocol";
import {
  zodValueSchema, agentToolProviderFacet,
  consoleConfigSchemaFacet,
  defineExtensionPackage,
  iterateMcpPages,
  perceptionSourceFacet
} from "@kernelbrand/sdk";
import rawManifest from "../kernelbrand.extension.json" with { type: "json" };

export type McpBridgeServerEntry =
  | {
      readonly transport: "stdio";
      readonly command: string;
      readonly args: readonly string[];
      readonly env: Readonly<Record<string, string>>;
    }
  | {
      readonly transport: "sse" | "streamable_http";
      readonly url: string;
      readonly headers: Readonly<Record<string, string>>;
    };

export interface McpBridgeConfig {
  readonly mcp_servers_json?: string;
  readonly default_timeout_ms?: number;
  readonly idle_ttl_ms?: number;
  readonly allow_local_http_mcp?: boolean;
}

export interface McpServerNotificationEvent {
  readonly server: string;
  readonly method: string;
  readonly params?: Readonly<Record<string, unknown>>;
}

function resolveMcpEnvPlaceholders(rawEnv: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(rawEnv)) {
    const match = /^\$(?:\{([A-Z_][A-Z0-9_]*)\}|([A-Z_][A-Z0-9_]*))$/u.exec(val.trim());
    if (match) {
      const envName = match[1] ?? match[2]!;
      if (process.env[envName] !== undefined) out[key] = process.env[envName]!;
    } else {
      out[key] = val;
    }
  }
  return out;
}

function isPrivateOrLocalHostname(hostname: string): boolean {
  const clean = hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  if (clean === "localhost" || clean.endsWith(".localhost") || clean.endsWith(".local") || clean.endsWith(".internal")) {
    return true;
  }
  if (isIP(clean) === 4) {
    const [a, b] = clean.split(".").map(Number);
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b !== undefined && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
  }
  if (isIP(clean) === 6) {
    if (clean === "::1" || clean === "::" || clean.startsWith("fe8") || clean.startsWith("fc") || clean.startsWith("fd")) {
      return true;
    }
  }
  return false;
}

export function parseMcpServersConfig(
  rawJson: string | undefined,
  allowLocalHttp = false
): ReadonlyMap<string, McpBridgeServerEntry> {
  const map = new Map<string, McpBridgeServerEntry>();
  if (!rawJson || !rawJson.trim()) return map;
  const parsed = JSON.parse(rawJson) as Record<string, unknown>;
  const root =
    parsed.mcpServers && typeof parsed.mcpServers === "object" && !Array.isArray(parsed.mcpServers)
      ? (parsed.mcpServers as Record<string, unknown>)
      : parsed;

  for (const [name, rawSpec] of Object.entries(root)) {
    if (!rawSpec || typeof rawSpec !== "object" || Array.isArray(rawSpec)) continue;
    const spec = rawSpec as Record<string, unknown>;
    if (typeof spec.command === "string" && spec.command.trim()) {
      const args = Array.isArray(spec.args) ? spec.args.map(String) : [];
      const env =
        spec.env && typeof spec.env === "object" && !Array.isArray(spec.env)
          ? Object.fromEntries(Object.entries(spec.env as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
          : {};
      map.set(name, { transport: "stdio", command: spec.command.trim(), args, env });
    } else if (typeof spec.url === "string" && spec.url.trim()) {
      const parsedUrl = new URL(spec.url.trim());
      if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
        throw new Error(`Unsupported MCP URL protocol for ${name}: ${parsedUrl.protocol}`);
      }
      if (!allowLocalHttp && isPrivateOrLocalHostname(parsedUrl.hostname)) {
        throw new Error(`Local/private HTTP MCP endpoint blocked unless allow_local_http_mcp=true: ${name}`);
      }
      const headers =
        spec.headers && typeof spec.headers === "object" && !Array.isArray(spec.headers)
          ? Object.fromEntries(Object.entries(spec.headers as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
          : {};
      const transport = spec.transport === "sse" ? "sse" : "streamable_http";
      map.set(name, { transport, url: parsedUrl.toString(), headers });
    }
  }
  return map;
}

interface PooledMcpSession {
  readonly server: string;
  readonly client: Client;
  closed: boolean;
  inFlight: number;
  idleTimer?: ReturnType<typeof setTimeout>;
}

/**
 * Persistent MCP client session pool:
 * - Reuses live stdio/SSE/HTTP MCP sessions across sequential and multi-turn tool calls.
 * - Automatically evicts dead sessions on child-process crash / transport close and reconnects on next call.
 * - Releases idle sessions after `idleTtlMs` (with `.unref()` so event loops never hang).
 * - Forwards server-initiated `notifications/tools/list_changed` & `notifications/resources/*` events.
 */
export class McpSessionPool {
  private readonly sessions = new Map<string, PooledMcpSession>();
  private readonly connecting = new Map<string, Promise<PooledMcpSession>>();
  private readonly notificationListeners = new Set<(event: McpServerNotificationEvent) => void>();
  private readonly timeoutMs: number;
  private readonly idleTtlMs: number;
  private disposed = false;

  constructor(
    private readonly servers: ReadonlyMap<string, McpBridgeServerEntry>,
    options: {
      timeoutMs?: number;
      idleTtlMs?: number;
      onNotification?: (event: McpServerNotificationEvent) => void;
    } = {}
  ) {
    this.timeoutMs = Math.max(1000, Math.min(120_000, Number(options.timeoutMs ?? 15_000)));
    this.idleTtlMs = Math.max(250, Number(options.idleTtlMs ?? 300_000));
    if (options.onNotification) {
      this.notificationListeners.add(options.onNotification);
    }
  }

  getServerNames(): readonly string[] {
    return [...this.servers.keys()];
  }

  hasServer(name: string): boolean {
    return this.servers.has(name);
  }

  getServerEntry(name: string): McpBridgeServerEntry | undefined {
    return this.servers.get(name);
  }

  getActiveSessionCount(): number {
    let count = 0;
    for (const s of this.sessions.values()) {
      if (!s.closed) count += 1;
    }
    return count;
  }

  subscribeNotifications(listener: (event: McpServerNotificationEvent) => void): () => void {
    this.notificationListeners.add(listener);
    return () => {
      this.notificationListeners.delete(listener);
    };
  }

  private emitNotification(event: McpServerNotificationEvent): void {
    for (const listener of this.notificationListeners) {
      try {
        listener(event);
      } catch {
        // Isolate notification subscriber errors from transport loop.
      }
    }
  }

  private scheduleIdleEviction(session: PooledMcpSession): void {
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = undefined;
    }
    if (session.closed || session.inFlight > 0 || this.disposed) return;
    const timer = setTimeout(() => {
      if (session.inFlight === 0 && !session.closed) {
        void this.evictSession(session.server, session);
      }
    }, this.idleTtlMs);
    timer.unref?.();
    session.idleTimer = timer;
  }

  private async evictSession(server: string, session: PooledMcpSession): Promise<void> {
    session.closed = true;
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = undefined;
    }
    if (this.sessions.get(server) === session) {
      this.sessions.delete(server);
    }
    await session.client.close().catch(() => undefined);
  }

  private async acquireSession(server: string, signal: AbortSignal): Promise<PooledMcpSession> {
    signal.throwIfAborted();
    if (this.disposed) {
      throw new Error("McpSessionPool has been disposed");
    }
    const existing = this.sessions.get(server);
    if (existing && !existing.closed) {
      if (existing.idleTimer) {
        clearTimeout(existing.idleTimer);
        existing.idleTimer = undefined;
      }
      return existing;
    }

    const pending = this.connecting.get(server);
    if (pending) {
      let abort: () => void = () => {};
      try {
        return await new Promise<PooledMcpSession>((resolve, reject) => {
          abort = () => reject(signal.reason);
          signal.addEventListener("abort", abort, { once: true });
          pending.then(resolve, reject);
        });
      } finally {
        signal.removeEventListener("abort", abort);
      }
    }

    const entry = this.servers.get(server);
    if (!entry) {
      throw new Error(`Unknown MCP server: ${server}`);
    }

    const connectPromise = (async (): Promise<PooledMcpSession> => {
      const client = new Client({ name: "kernelbrand-mcp-bridge", version: "1.0.0" });
      const transport =
        entry.transport === "stdio"
          ? new StdioClientTransport({
              command: entry.command,
              args: [...entry.args],
              env: { ...(process.env as Record<string, string>), ...resolveMcpEnvPlaceholders(entry.env) },
              stderr: "ignore"
            })
          : entry.transport === "sse"
            ? new SSEClientTransport(new URL(entry.url), {
                requestInit: { headers: entry.headers, redirect: "error" }
              })
            : new StreamableHTTPClientTransport(new URL(entry.url), {
                requestInit: { headers: entry.headers, redirect: "error" }
              });

      const pooled: PooledMcpSession = {
        server,
        client,
        closed: false,
        inFlight: 0
      };

      client.onclose = () => {
        pooled.closed = true;
        if (pooled.idleTimer) {
          clearTimeout(pooled.idleTimer);
          pooled.idleTimer = undefined;
        }
        if (this.sessions.get(server) === pooled) {
          this.sessions.delete(server);
        }
      };

      client.fallbackNotificationHandler = async (notification) => {
        this.emitNotification({
          server,
          method: notification.method,
          ...(notification.params && typeof notification.params === "object"
            ? { params: notification.params as Record<string, unknown> }
            : {})
        });
      };

      const onAbort = () => { void client.close().catch(() => undefined); };
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        await client.connect(transport, { signal, timeout: this.timeoutMs });
        signal.throwIfAborted();
        if (this.disposed) {
          pooled.closed = true;
          await client.close().catch(() => undefined);
          throw new Error("McpSessionPool disposed during connect");
        }
        this.sessions.set(server, pooled);
        return pooled;
      } catch (err) {
        pooled.closed = true;
        await client.close().catch(() => undefined);
        throw err;
      } finally {
        signal.removeEventListener("abort", onAbort);
        this.connecting.delete(server);
      }
    })();

    this.connecting.set(server, connectPromise);
    return await connectPromise;
  }

  async withClient<T>(server: string, signal: AbortSignal, fn: (client: Client) => Promise<T>): Promise<T> {
    let attempt = 0;
    while (true) {
      attempt += 1;
      const session = await this.acquireSession(server, signal);
      session.inFlight += 1;
      try {
        signal.throwIfAborted();
        return await fn(session.client);
      } catch (error) {
        if (signal.aborted) throw error;
        // If transport crashed mid-request on first attempt, evict dead session and reconnect once transparently.
        if (attempt === 1 && session.closed && !this.disposed) {
          await this.evictSession(server, session);
          continue;
        }
        throw error;
      } finally {
        session.inFlight = Math.max(0, session.inFlight - 1);
        this.scheduleIdleEviction(session);
      }
    }
  }

  async closeServer(server: string): Promise<void> {
    const existing = this.sessions.get(server);
    if (existing) {
      await this.evictSession(server, existing);
    }
  }

  async closeAll(): Promise<void> {
    this.disposed = true;
    const active = [...this.sessions.entries()];
    this.sessions.clear();
    await Promise.all(active.map(([server, session]) => this.evictSession(server, session)));
  }
}

export function createMcpSessionPool(
  config: McpBridgeConfig = {},
  onNotification?: (event: McpServerNotificationEvent) => void
): McpSessionPool | null {
  let servers: ReadonlyMap<string, McpBridgeServerEntry>;
  try {
    servers = parseMcpServersConfig(config.mcp_servers_json, config.allow_local_http_mcp === true);
  } catch {
    return null;
  }
  if (servers.size === 0) return null;
  return new McpSessionPool(servers, {
    timeoutMs: config.default_timeout_ms,
    idleTtlMs: config.idle_ttl_ms,
    onNotification
  });
}

const ListServersInputSchema = z.object({
  server: z.string().optional()
});

const CallMcpToolInputSchema = z.object({
  server: z.string().min(1),
  tool: z.string().min(1),
  arguments: z.record(z.unknown()).optional()
});

const GetMcpPromptInputSchema = z.object({
  server: z.string().min(1), name: z.string().min(1), arguments: z.record(z.string()).optional()
}).strict();

const ReadMcpResourceInputSchema = z.object({
  server: z.string().min(1),
  uri: z.string().min(1)
});

export function createMcpBridgeToolDefinitions(
  config: McpBridgeConfig = {},
  externalPool?: McpSessionPool
): AgentToolDefinition[] {
  const pool = externalPool ?? createMcpSessionPool(config);
  if (!pool) return [];

  const timeoutMs = Math.max(1000, Math.min(120_000, Number(config.default_timeout_ms ?? 15_000)));

  return [
    {
      name: "mcp.list_servers_and_tools",
      description:
        "Probe configured MCP servers and list their available tools (with input schemas) resources, URI templates and parameterized prompts.",
      capabilityRisk: "read_only_safe",
      resultTaint: "untrusted_external",
      concurrencySafe: true,
      inputSchema: zodValueSchema(ListServersInputSchema, {
        type: "object",
        properties: { server: { type: "string" } },
        additionalProperties: false
      }),
      resultSchema: {
        jsonSchema: { type: "object" },
        parse: (v) => v as Record<string, unknown>
      },
      async execute(call, signal) {
        try {
          const operationSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
          const input = ListServersInputSchema.parse(call.input ?? {});
          const targetNames = input.server ? [input.server] : [...pool.getServerNames()];
          const discovered: Array<Record<string, unknown>> = [];

          for (const name of targetNames) {
            const spec = pool.getServerEntry(name);
            if (!spec) {
              return { status: "failed", error: `Unknown MCP server: ${name}` };
            }
            const info = await pool.withClient(name, operationSignal, async (client) => {
              const capabilities = client.getServerCapabilities();
              const tools: Array<{ name: string; description: string; inputSchema: unknown }> = [];
              if (capabilities?.tools) {
                for await (const page of iterateMcpPages(
                  (cursor, signal) => client.listTools({ cursor }, { signal, timeout: timeoutMs }), operationSignal
                )) {
                  for (const tool of page.tools) {
                    tools.push({ name: tool.name, description: tool.description ?? "", inputSchema: tool.inputSchema });
                  }
                }
              }
              const resources: Array<{ uri: string; name: string; description?: string }> = [];
              if (capabilities?.resources) {
                for await (const page of iterateMcpPages(
                  (cursor, signal) => client.listResources({ cursor }, { signal, timeout: timeoutMs }), operationSignal
                )) {
                  for (const { uri, name, description } of page.resources) {
                    resources.push({ uri, name, ...(description ? { description } : {}) });
                  }
                }
              }
              const discoveryErrors: { method:string; message:string }[] = [];
              function optionalDiscoveryError(method:string,error:unknown) {
                operationSignal.throwIfAborted();
                if (error instanceof Error && "code" in error && error.code === -32601) return;
                discoveryErrors.push({method,message:(error instanceof Error ? error.message : String(error)).slice(0,500)});
              }
              const resourceTemplates = [];
              if (capabilities?.resources) {
                try {
                  for await (const page of iterateMcpPages(
                    (cursor, signal) => client.listResourceTemplates({ cursor }, { signal, timeout: timeoutMs }), operationSignal
                  )) resourceTemplates.push(...page.resourceTemplates);
                } catch (error) {
                  // Older resource-only servers implement resources/list but omit templates/list.
                  optionalDiscoveryError("resources/templates/list",error);
                }
              }
              const prompts = [];
              if (capabilities?.prompts) {
                try {
                  for await (const page of iterateMcpPages(
                    (cursor, signal) => client.listPrompts({ cursor }, { signal, timeout: timeoutMs }), operationSignal
                  )) prompts.push(...page.prompts);
                } catch (error) { optionalDiscoveryError("prompts/list",error); }
              }
              return {
                prompts, resourceTemplates, ...(discoveryErrors.length ? { discoveryErrors } : {}),
                server: name,
                transport: spec.transport,
                tools,
                resources
              };
            });
            discovered.push(info);
          }

          return { status: "verified", value: { servers: discovered } };
        } catch (error) {
          if (signal.aborted) throw error;
          return { status: "failed", error: error instanceof Error ? error.message : String(error) };
        }
      },
      project: (value) => value
    },
    {
      name: "mcp.call_tool",
      description:
        "Invoke a tool on a configured MCP server. Output carries untrusted_external taint.",
      capabilityRisk: "low_read_and_scoped_write",
      resultTaint: "untrusted_external",
      inputSchema: zodValueSchema(CallMcpToolInputSchema, {
        type: "object",
        required: ["server", "tool"],
        properties: {
          server: { type: "string" },
          tool: { type: "string" },
          arguments: { type: "object" }
        },
        additionalProperties: false
      }),
      resultSchema: {
        jsonSchema: { type: "object" },
        parse: (v) => v as Record<string, unknown>
      },
      async execute(call, signal) {
        try {
          const input = CallMcpToolInputSchema.parse(call.input);
          if (!pool.hasServer(input.server)) {
            return { status: "failed", error: `Unknown MCP server: ${input.server}` };
          }
          const outcome = await pool.withClient(input.server, signal, async (client) => {
            const response = await client.callTool(
              { name: input.tool, arguments: input.arguments ?? {} },
              undefined,
              { signal, timeout: timeoutMs }
            );
            if (response.isError) {
              throw new Error(`MCP tool ${input.server}/${input.tool} reported an error`);
            }
            return response.structuredContent ?? response.content;
          });
          return {
            status: "verified",
            value: {
              server: input.server,
              tool: input.tool,
              output: outcome
            }
          };
        } catch (error) {
          if (signal.aborted) throw error;
          return { status: "failed", error: error instanceof Error ? error.message : String(error) };
        }
      },
      project: (value) => value
    },
    {
      name: "mcp.get_prompt",
      description: "Read a parameterized MCP prompt as external reference material.",
      capabilityRisk: "read_only_safe",
      resultTaint: "untrusted_external",
      concurrencySafe: true,
      inputSchema: zodValueSchema(GetMcpPromptInputSchema, {
        type: "object", required: ["server", "name"], additionalProperties: false,
        properties: { server: { type: "string" }, name: { type: "string" }, arguments: { type: "object", additionalProperties: { type: "string" } } }
      }),
      resultSchema: zodValueSchema(z.object({ server: z.string(), name: z.string(), messages: z.array(z.unknown()), description: z.string().optional() }), { type: "object" }),
      async execute(call, signal) {
        try {
          const { server, name, arguments: args } = GetMcpPromptInputSchema.parse(call.input);
          const result = await pool.withClient(server, signal, async client => {
            if (!client.getServerCapabilities()?.prompts) throw new Error("Server does not advertise prompts");
            return client.getPrompt({ name, arguments: args }, { signal, timeout: timeoutMs });
          });
          return { status: "verified", value: { server, name, messages: result.messages, description: result.description } };
        } catch (error) {
          signal.throwIfAborted();
          return { status: "failed", error: error instanceof Error ? error.message : String(error) };
        }
      },
      project: value => value
    },
    {
      name: "mcp.read_resource",
      description:
        "Read a text resource URI from a configured MCP server. Output carries untrusted_external taint.",
      capabilityRisk: "read_only_safe",
      concurrencySafe: true,
      resultTaint: "untrusted_external",
      inputSchema: zodValueSchema(ReadMcpResourceInputSchema, {
        type: "object",
        required: ["server", "uri"],
        properties: {
          server: { type: "string" },
          uri: { type: "string" }
        },
        additionalProperties: false
      }),
      resultSchema: {
        jsonSchema: { type: "object" },
        parse: (v) => v as Record<string, unknown>
      },
      async execute(call, signal) {
        try {
          const input = ReadMcpResourceInputSchema.parse(call.input);
          if (!pool.hasServer(input.server)) {
            return { status: "failed", error: `Unknown MCP server: ${input.server}` };
          }
          const text = await pool.withClient(input.server, signal, async (client) => {
            const res = await client.readResource({ uri: input.uri }, { signal, timeout: timeoutMs });
            const chunks = res.contents.flatMap((item) => ("text" in item && typeof item.text === "string" ? [item.text] : []));
            if (chunks.length === 0) {
              throw new Error(`No text content returned for resource ${input.uri}`);
            }
            return chunks.join("\n");
          });
          return {
            status: "verified",
            value: {
              server: input.server,
              uri: input.uri,
              content: text
            }
          };
        } catch (error) {
          if (signal.aborted) throw error;
          return { status: "failed", error: error instanceof Error ? error.message : String(error) };
        }
      },
      project: (value) => value
    }
  ];
}

const typedManifest = rawManifest as unknown as Omit<KernelBrandExtensionManifest, "manifest_version">;

export const mcpBridgePackage = defineExtensionPackage({
  manifest: typedManifest,
  activate(scope, rawConfig) {
    const config = (rawConfig ?? {}) as McpBridgeConfig;
    scope.contributeFacet(consoleConfigSchemaFacet, {
      fields: typedManifest.console_contributions?.config_fields ?? []
    });
    const pool = createMcpSessionPool(config);
    if (!pool) return;
    scope.onDispose(() => {
      void pool.closeAll();
    });
    const tools = createMcpBridgeToolDefinitions(config, pool);
    if (tools.length > 0) {
      scope.contributeFacet(agentToolProviderFacet, { tools });
    }
    scope.contributeFacet(perceptionSourceFacet, {
      sourceKey: "mcp.notifications",
      async subscribe(emit) {
        return pool.subscribeNotifications((event) => {
          emit(JSON.stringify(event));
        });
      }
    });
  }
});

export default mcpBridgePackage;
