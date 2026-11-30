import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import mcpBridgePackage, {
  createMcpBridgeToolDefinitions,
  createMcpSessionPool,
  type McpServerNotificationEvent
} from "./index.js";

describe("builtin.mcp-bridge persistent session pool & stdio MCP client bridge", () => {
  it("reuses stateful MCP sessions across calls, forwards notifications, reconnects on crash, and closes cleanly", async () => {
    expect(mcpBridgePackage.manifest.default_enabled).toBe(false);
    expect(createMcpBridgeToolDefinitions({})).toEqual([]);

    const dir = mkdtempSync(join(tmpdir(), "kernelbrand-mcp-bridge-test-"));
    const notifications: McpServerNotificationEvent[] = [];
    let pool: ReturnType<typeof createMcpSessionPool> = null;
    try {
      const scriptPath = join(dir, "mock-mcp-server.mjs");
      writeFileSync(
        scriptPath,
        [
          'import { createInterface } from "node:readline";',
          'const send = (body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...body }) + "\\n");',
          "let counter = 0;",
          'const tools = [',
          '  { name: "echo_upper", description: "Uppercase input text", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },',
          '  { name: "bump_counter", description: "Stateful session counter", inputSchema: { type: "object", properties: { crashAfter: { type: "boolean" } } } }',
          "];",
          'const resources = [{ uri: "memo://architecture", name: "Architecture Guide", description: "IoC overview" }];',
          'createInterface({ input: process.stdin }).on("line", (line) => {',
          "  if (!line.trim()) return;",
          "  const msg = JSON.parse(line);",
          "  if (msg.id === undefined) return;",
          "  let result = {};",
          '  if (msg.method === "initialize") {',
          '    result = { protocolVersion: msg.params.protocolVersion, serverInfo: { name: "demo-mcp", version: "1.0.0" }, capabilities: { tools: { listChanged: true }, resources: { subscribe: true }, prompts: {} } };',
          '  } else if (msg.method === "tools/list") {',
          "    result = { tools };",
          '  } else if (msg.method === "resources/templates/list") {',
          '    result = { resourceTemplates: [{ uriTemplate: "memo://{id}", name: "Memo" }] };',
          '  } else if (msg.method === "prompts/list") {',
          '    result = msg.params?.cursor ? { prompts: [{ name: "second" }] } : { nextCursor: "page2", prompts: [{ name: "summary", arguments: [{ name: "topic", required: true }] }] };',
          '  } else if (msg.method === "prompts/get") {',
          '    result = { messages: [{ role: "user", content: { type: "text", text: msg.params.arguments.topic } }] };',
          '  } else if (msg.method === "resources/list") {',
          "    result = { resources };",
          '  } else if (msg.method === "tools/call" && msg.params?.name === "echo_upper") {',
          '    result = { content: [{ type: "text", text: String(msg.params.arguments?.text ?? "").toUpperCase() }] };',
          '  } else if (msg.method === "tools/call" && msg.params?.name === "bump_counter") {',
          "    counter += 1;",
          '    send({ method: "notifications/tools/list_changed", params: { seq: counter } });',
          "    send({ id: msg.id, result: { structuredContent: { pid: process.pid, count: counter }, content: [{ type: \"text\", text: String(counter) }] } });",
          "    if (msg.params.arguments?.crashAfter) { setTimeout(() => process.exit(1), 10); }",
          "    return;",
          '  } else if (msg.method === "resources/read" && msg.params?.uri === "memo://architecture") {',
          '    result = { contents: [{ uri: "memo://architecture", text: "Orthogonal IoC MCP resource content" }] };',
          "  } else {",
          '    send({ id: msg.id, error: { code: -32601, message: "Method not found" } });',
          "    return;",
          "  }",
          "  send({ id: msg.id, result });",
          "});"
        ].join("\n"),
        "utf8"
      );

      const config = {
        mcp_servers_json: JSON.stringify({
          mcpServers: {
            demo: {
              command: process.execPath,
              args: [scriptPath]
            }
          }
        }),
        default_timeout_ms: 10_000
      };
      pool = createMcpSessionPool(config, (ev) => notifications.push(ev));
      expect(pool).not.toBeNull();
      const tools = createMcpBridgeToolDefinitions(config, pool!);

      const byName = new Map(tools.map((t) => [t.name, t]));
      expect([...byName.keys()]).toEqual(["mcp.list_servers_and_tools", "mcp.call_tool", "mcp.get_prompt", "mcp.read_resource"]);
      expect(byName.get("mcp.call_tool")?.resultTaint).toBe("untrusted_external");
      expect(byName.get("mcp.read_resource")?.resultTaint).toBe("untrusted_external");

      const signal = new AbortController().signal;
      const listed = await byName.get("mcp.list_servers_and_tools")!.execute(
        { kind: "tool", id: "m1", name: "mcp.list_servers_and_tools", input: {} },
        signal
      );
      expect(listed).toMatchObject({
        status: "verified",
        value: {
          servers: [
            {
              server: "demo",
              transport: "stdio",
              resources: [{ uri: "memo://architecture" }],
              prompts: [{ name: "summary" }, { name: "second" }],
              resourceTemplates: [{ uriTemplate: "memo://{id}" }]
            }
          ]
        }
      });

      const prompt = byName.get("mcp.get_prompt")!;
      expect(prompt.resultTaint).toBe("untrusted_external");
      expect(await prompt.execute({ kind: "tool", id: "prompt", name: prompt.name, input: {
        server: "demo", name: "summary", arguments: { topic: "review" }
      } }, signal)).toMatchObject({ status: "verified", value: { messages: [{ role: "user", content: { text: "review" } }] } });
      const bump1 = await byName.get("mcp.call_tool")!.execute(
        { kind: "tool", id: "b1", name: "mcp.call_tool", input: { server: "demo", tool: "bump_counter", arguments: {} } },
        signal
      );
      const bump2 = await byName.get("mcp.call_tool")!.execute(
        {
          kind: "tool",
          id: "b2",
          name: "mcp.call_tool",
          input: { server: "demo", tool: "bump_counter", arguments: { crashAfter: true } }
        },
        signal
      );
      expect(bump1.status).toBe("verified");
      expect(bump2.status).toBe("verified");
      if (bump1.status === "verified" && bump2.status === "verified") {
        const out1 = (bump1.value as { output: { pid: number; count: number } }).output;
        const out2 = (bump2.value as { output: { pid: number; count: number } }).output;
        expect(out1.count).toBe(1);
        expect(out2.count).toBe(2);
        expect(out2.pid).toBe(out1.pid);
      }
      expect(notifications.some((n) => n.method === "notifications/tools/list_changed")).toBe(true);

      // Wait for simulated child exit, then verify automatic transparent reconnection on next call!
      await expect.poll(() => pool!.getActiveSessionCount()).toBe(0);
      const bumpAfterCrash = await byName.get("mcp.call_tool")!.execute(
        { kind: "tool", id: "b3", name: "mcp.call_tool", input: { server: "demo", tool: "bump_counter", arguments: {} } },
        signal
      );
      expect(bumpAfterCrash).toMatchObject({
        status: "verified",
        value: {
          server: "demo",
          tool: "bump_counter",
          output: { count: 1 }
        }
      });

      const resource = await byName.get("mcp.read_resource")!.execute(
        {
          kind: "tool",
          id: "m3",
          name: "mcp.read_resource",
          input: { server: "demo", uri: "memo://architecture" }
        },
        signal
      );
      expect(resource).toEqual({
        status: "verified",
        value: {
          server: "demo",
          uri: "memo://architecture",
          content: "Orthogonal IoC MCP resource content"
        }
      });
    } finally {
      await pool?.closeAll();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
