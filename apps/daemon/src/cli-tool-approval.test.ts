import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { AgentModelAdapter } from "@kernelbrand/protocol";
import { createStandaloneCliAgent, parseAgentCliArgs } from "./agent-cli.js";
import { deliverCliTurn } from "./cli-tool-approval.js";

it("shows the CLI workspace diff and waits for an operator before applying the change set", async () => {
  const root = mkdtempSync(join(tmpdir(), "kernelbrand-cli-approval-"));
  const adapter: AgentModelAdapter = {
    capabilities: { tools: true, structuredOutput: false },
    async *model({ rounds, tools }) {
      if (!rounds.length) {
        expect(tools.map((tool) => tool.name)).toContain("workspace.preview_changes");
        yield {
          kind: "tool",
          id: "preview",
          name: "workspace.preview_changes",
          input: { changes: [{ kind: "create", path: "hello.ts", content: "export const hello = 123;\n" }] }
        };
      } else if (rounds.length === 1) {
        const result = rounds[0]!.receipts[0]!.result;
        expect(result.status).toBe("verified");
        const id = result.status !== "failed" && (result.value as { changeSetId: string }).changeSetId;
        yield { kind: "tool", id: "commit", name: "workspace.apply_changes", input: { changeSetId: id } };
      } else {
        yield { kind: "delta", text: "Written." };
      }
      yield { kind: "finish" };
    }
  };
  const { runtime, host } = await createStandaloneCliAgent(parseAgentCliArgs(["--workspace", root]), {
    adapter
  });
  try {
    const signal = new AbortController().signal;
    const report = await runtime.ingest(
      {
        sessionId: "session:cli",
        principalId: "owner:local",
        principalTrust: "owner_verified",
        text: "Create hello.ts"
      },
      signal
    );
    const turn = report.cycles.at(-1);
    expect(turn?.action.stopReason).toBe("suspended_for_approval");
    const output: string[] = [];
    const io = { writeOut: (s: string) => output.push(s), writeErr: (s: string) => output.push(s) };
    expect(await deliverCliTurn(runtime, host, turn, signal, io)).toBe(2);
    expect(existsSync(join(root, "hello.ts"))).toBe(false);
    expect(
      await deliverCliTurn(runtime, host, turn, signal, io, async () => {
        expect(output.join("")).toContain("+export const hello");
        return "y";
      })
    ).toBe(0);
    expect(readFileSync(join(root, "hello.ts"), "utf8")).toBe("export const hello = 123;\n");
    expect(output.join("")).toContain("Written.");
  } finally {
    runtime.stop();
    for (const pkg of host.listPackages()) host.unmountPackage(pkg.manifest.extension_id);
    rmSync(root, { recursive: true, force: true });
  }
});

it("renders plan details and resumes a CLI question with the chosen option ID", async () => {
  const root = mkdtempSync(join(tmpdir(), "kernelbrand-cli-question-"));
  const adapter: AgentModelAdapter = {
    capabilities: { tools: true, structuredOutput: false },
    async *model({ step, messages }) {
      if (!step) {
        yield { kind: "tool", id: "cli-question", name: "agent.ask_user", input: { questions: [{
          id: "plan", header: "Review", question: "Proceed with the plan?", detail: "Read before writing",
          options: [{ id: "yes", label: "Proceed" }, { id: "no", label: "Revise" }],
          intent: { kind: "plan_review", approveOptionId: "yes" }
        }] } };
      } else {
        expect(messages).toEqual(expect.arrayContaining([expect.objectContaining({ role: "tool", callId: "cli-question",
          result: { status: "verified", value: { answers: [{ id: "plan", selected: ["yes"] }] } } })]));
        yield { kind: "delta", text: "Plan decision recorded." };
      }
    }
  };
  const { runtime, host } = await createStandaloneCliAgent(parseAgentCliArgs(["--workspace", root]), { adapter, enableUserQuestions: true });
  try {
    const signal = new AbortController().signal;
    const turn = (await runtime.ingest({ sessionId: "session:cli", principalId: "owner:local", principalTrust: "owner_verified", text: "Review the plan" }, signal)).cycles.at(-1);
    expect(turn?.action.suspendedCheckpoint?.suspensionKind).toBe("user_question");
    const output: string[] = [];
    const io = { writeOut: (text: string) => output.push(text), writeErr: (text: string) => output.push(text) };
    expect(await deliverCliTurn(runtime, host, turn, signal, io, async prompt => {
      expect(prompt).toContain("Read before writing");
      expect(prompt).toContain("1. Proceed");
      return "1";
    })).toBe(0);
    expect(output.join("")).toContain("Plan decision recorded.");
  } finally {
    runtime.stop();
    await host.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});
