import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentModelAdapter } from "@kernelbrand/protocol";
import { expect, it } from "vitest";
import { createStandaloneCliAgent, parseAgentCliArgs, runAgentCli } from "./agent-cli.js";

const signatures = [
  ["systematic-code-engineering", "Systematic Code Engineering SOP"],
  ["verified-research-synthesis", "Verified Research & Epistemic Synthesis SOP"],
  ["codebase-architecture-review", "Codebase Architecture Review"],
  ["root-cause-debugging", "Root Cause Debugging"],
  ["structured-plan-and-decomposition", "Structured Plan and Decomposition"],
  ["skill-and-extension-authoring", "Skill and Extension Authoring"],
  ["verification-and-deliverable-packaging", "Verification and Deliverable Packaging"]
] as const;

it("activates all seven bundled manuals through the standalone CLI's real slash path", async () => {
  const root = mkdtempSync(join(tmpdir(), "kernelbrand-cli-bundled-skills-"));
  let expected = "";
  const agent = await createStandaloneCliAgent(parseAgentCliArgs(["--workspace", root]), {
    adapter: {
      async *model(request) {
        expect(request.prompt.observations.map(observation => observation.content).join("\n")).toContain(expected);
        yield { kind: "delta", text: "Manual active." };
      }
    }
  });
  try {
    for (const [slug, title] of signatures) {
      expected = title;
      const turn = await agent.submit(`/${slug} Evaluate the fixture.`);
      expect(turn.cycles.at(-1)?.delivery.text).toBe("Manual active.");
    }
  } finally { await agent.close(); rmSync(root, { recursive: true, force: true }); }
});

it("enforces independent model and user invocation rules and narrows tools on activation", async () => {
  const root = mkdtempSync(join(tmpdir(), "kernelbrand-cli-skill-invocation-"));
  const projectSkill = (name: string, flags: string) => {
    const folder = join(root, ".agents", "skills", name);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "SKILL.md"), `---\nname: ${name}\ndescription: Test an invocation rule.\n${flags}\n---\nManual for ${name}.\n`);
  };
  projectSkill("user-only", "disable-model-invocation: true");
  projectSkill("model-only", "user-invocable: false\nallowed-tools: []");
  let discover = true;
  const cli = await createStandaloneCliAgent(parseAgentCliArgs(["--workspace", root]), {
    adapter: { capabilities: { tools: true, structuredOutput: false }, async *model(request) {
      if (!discover) {
        expect(request.prompt.observations).toContainEqual({ content: expect.stringContaining("Manual for user-only.") });
        yield { kind: "delta", text: "User invoked." };
        return;
      }
      const receipts = request.rounds.flatMap(round => round.receipts);
      if (receipts.length === 0) {
        yield { kind: "tool", id: "catalog", name: "agent.list_skills", input: { query: "-only" } };
        return;
      }
      if (receipts.length === 1) {
        expect(receipts[0]?.result).toMatchObject({ status: "verified", value: { count: 1, skills: [{ slug: "model-only" }] } });
        yield { kind: "tool", id: "forbidden", name: "agent.activate_skill", input: { packageId: "project.skill.user-only" } };
        return;
      }
      if (receipts.length === 2) {
        expect(receipts[1]?.result).toMatchObject({ status: "failed" });
        yield { kind: "tool", id: "permitted", name: "agent.activate_skill", input: { packageId: "project.skill.model-only" } };
        return;
      }
      expect(receipts[2]?.result).toMatchObject({ status: "verified", value: { packageId: "project.skill.model-only" } });
      expect(request.tools.map(tool => tool.name)).not.toContain("workspace.read_file");
      expect(request.tools.map(tool => tool.name)).toContain("agent.read_skill_resource");
      yield { kind: "delta", text: "Model invoked." };
    } }
  });
  try {
    expect(() => cli.submit("/model-only test")).toThrow("unavailable or unauthorized");
    expect((await cli.submit("Discover a manual.")).cycles.at(-1)?.delivery.text).toBe("Model invoked.");
    discover = false;
    expect((await cli.submit("/user-only test")).cycles.at(-1)?.delivery.text).toBe("User invoked.");
  } finally { await cli.close(); rmSync(root, { recursive: true, force: true }); }
});

it("runs the architecture-review slash command and @file mention through read-only Git, resource, deliverable and metered CLI receipts", async () => {
  const root = mkdtempSync(join(tmpdir(), "kernelbrand-cli-architecture-skill-"));
  const path = "packages/agent-core/src/kernel/turn-runtime.ts";
  const report = "review.md";
  const review = "# Fixture architecture report\n";
  const user = `Review @${path}#L1-L1 and present ${report}.`;
  const packageId = "skill.codebase-architecture-review";
  let modelCalls = 0;
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
  const adapter: AgentModelAdapter = {
    capabilities: { tools: true, structuredOutput: false },
    async *model(request) {
      modelCalls++;
      const byName = new Map(request.rounds.flatMap(round => round.receipts.map(receipt => [receipt.call.name, receipt.result] as const)));
      const names = request.tools.map(tool => tool.name);
      expect(request.prompt.users).toContain(user);
      const context = request.prompt.observations.map(observation => observation.content).join("\n");
      expect(context).toContain("Codebase Architecture Review");
      expect(context).toContain("export const fixture = true;");
      expect(names).toEqual(expect.arrayContaining([
        "agent.read_skill_resource", "workspace.git_log", "workspace.git_blame", "agent.present_deliverable"
      ]));
      expect(names).not.toContain("workspace.run_command");
      if (!byName.size) {
        yield { kind: "tool", id: "resource", name: "agent.read_skill_resource", input: { packageId, path: "references/review-severity-rubric.md" } };
        yield { kind: "tool", id: "history", name: "workspace.git_log", input: { path, maxCount: 1 } };
        yield { kind: "tool", id: "blame", name: "workspace.git_blame", input: { path, startLine: 1, endLine: 1 } };
        yield { kind: "tool", id: "deliverable", name: "agent.present_deliverable", input: { path: report, title: "Architecture report" } };
      } else {
        expect(byName.get("agent.read_skill_resource")).toMatchObject({ status: "verified", value: { text: expect.stringContaining("Review severity rubric") } });
        expect(byName.get("workspace.git_log")).toMatchObject({ status: "verified", value: { commits: [{ subject: "Fixture architecture" }] } });
        expect(byName.get("workspace.git_blame")).toMatchObject({ status: "verified", value: { lines: [{ line: 1, text: "export const fixture = true;" }] } });
        expect(byName.get("agent.present_deliverable")).toMatchObject({ status: "verified", value: {
          path: report, sha256: createHash("sha256").update(review).digest("hex")
        } });
        yield { kind: "delta", text: "Review complete." };
      }
      yield { kind: "finish", usage: { inputTokens: 10, outputTokens: 3, totalTokens: 13, cachedInputTokens: 4 } };
    }
  };
  try {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), "export const fixture = true;\n");
    writeFileSync(join(root, report), review);
    git("init", "-q");
    git("add", "--", path, report);
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false",
      "commit", "-q", "-m", "Fixture architecture");
    const out: string[] = [], err: string[] = [];
    const code = await runAgentCli(
      ["--workspace", root, "--read-only", "--prompt", "/codebase-architecture-review " + user],
      { writeOut: value => out.push(value), writeErr: value => err.push(value) }, { adapter }
    );
    expect(code).toBe(0);
    expect(modelCalls).toBe(2);
    expect(out.join("")).toContain("Review complete.");
    expect(err.join("")).toContain("Deliverable: Architecture report (review.md, sha256");
    expect(err.join("")).toContain("Tokens: 20 input, 6 output, 8 cached input");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("rejects resuming a pending Owner question when its activated skill digest changes", async () => {
  const root = mkdtempSync(join(tmpdir(), "kernelbrand-cli-skill-resume-"));
  const skill = join(root, ".agents", "skills", "decision", "SKILL.md");
  mkdirSync(dirname(skill), { recursive: true });
  const source = "---\nname: decision\ndescription: Review a fixture decision.\n---\nRequest one explicit decision.\n";
  writeFileSync(skill, source);
  const cli = await createStandaloneCliAgent(parseAgentCliArgs(["--workspace", root]), {
    enableUserQuestions: true,
    adapter: {
      capabilities: { tools: true, structuredOutput: false },
      async *model() {
        yield { kind: "tool", id: "skill-question", name: "agent.ask_user", input: {
          questions: [{ id: "permission", question: "Continue?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] }]
        } };
      }
    }
  });
  try {
    const turn = await cli.submit("/decision Confirm the fixture.");
    const checkpoint = turn.cycles.at(-1)?.action.suspendedCheckpoint;
    expect(checkpoint).toBeDefined();
    expect(cli.runtime.listSuspendedCheckpoints()[0]?.recoveryContext?.skillPins).toEqual([{
      packageId: "project.skill.decision", documentDigest: createHash("sha256").update(source).digest("hex"), originTrust: "untrusted_workspace"
    }]);
    writeFileSync(skill, source + "Edited after suspension.\n");
    await expect(cli.runtime.resumeSuspendedTurn(checkpoint!.checkpointId, { action: "answer_questions",
      answers: [{ id: "permission", selected: ["yes"] }] })).rejects.toMatchObject({ code: "SUSPENDED_TURN_DEPENDENCY_UNAVAILABLE" });
  } finally { await cli.close(); rmSync(root, { recursive: true, force: true }); }
});
