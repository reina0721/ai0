import { expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUniversalAgent } from "@kernelbrand/agent-runtime";
import { ExtensionCoreHost } from "@kernelbrand/extension-core";
import type { AgentModelAdapter } from "@kernelbrand/protocol";

// Test fixture loads the plugin through its published extension entry point.
import { discoverAndMountExtensions } from "@kernelbrand/sdk";
import { fileURLToPath } from "node:url";

it("expands a scoped line range and reports exact changes against dirty initial content", async () => {
  const root = mkdtempSync(join(tmpdir(), "kernelbrand-deliverable-"));
  const host = new ExtensionCoreHost();
  const file = join(root, "draft.md");
  let requests = 0;
  const adapter: AgentModelAdapter = {
    capabilities: { tools: true, structuredOutput: false },
    async *model(req) {
      requests++;
      if (req.step === 0) {
        expect(req.prompt.observations).toContainEqual({
          content: JSON.stringify({ path: "draft.md", startLine: 2, content: "dirty\n" })
        });
        expect(req.prompt.system.join("")).not.toContain("dirty");
        writeFileSync(file, "baseline\nnew content\nlast\n");
        yield {
          kind: "tool",
          name: "agent.present_deliverable",
          id: "register",
          input: { path: "draft.md", title: "Evidence" }
        };
      } else yield { kind: "delta", text: "Ready." };
      yield { kind: "finish", usage: { inputTokens: 4, outputTokens: 1, totalTokens: 5, cachedInputTokens: 2 } };
    }
  };
  writeFileSync(file, "baseline\ndirty\n");
  let runtime: ReturnType<typeof createUniversalAgent> | undefined;
  try {
    await discoverAndMountExtensions(host, {
      pluginDirs: [fileURLToPath(new URL("../../../plugins/agent-tools", import.meta.url))],
      configByPackageId: { "builtin.workspace-tools": { workspace_root: root, enable_write_edit: false } }
    });
    host.setPackageEnabled("builtin.workspace-tools", true);
    runtime = createUniversalAgent({
      host,
      adapter,
      enableIntrinsicTools: true,
      bypassExpression: true,
      bypassPerception: true,
      toolRoutingMode: "direct_inline"
    });
    const turn = await runtime.ingest({
      text: "Review @draft.md#L2-L2",
      sessionId: "case",
      principalId: "owner:local",
      principalTrust: "owner_verified"
    });
    expect(
      turn.cycles.at(-1)?.action.deliverables,
      JSON.stringify(turn.cycles.at(-1)?.action.rounds)
    ).toMatchObject({
      files: [{ path: "draft.md", title: "Evidence", sha256: expect.stringMatching(/^[0-9a-f]{64}$/u) }],
      changes: [{ path: "draft.md", kind: "modified", addedLines: 2, deletedLines: 1 }],
      partial: false
    });
    expect(turn.cycles.at(-1)?.action.usage?.totalTokens).toBe(10);
    await expect(
      runtime.ingest({
        text: "Read @../elsewhere",
        sessionId: "case",
        principalId: "owner:local",
        principalTrust: "owner_verified"
      })
    ).rejects.toThrow(/escapes/u);
    expect(requests).toBe(2);
  } finally {
    runtime?.stop();
    await host.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});
