import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentModelAdapterFacet } from "@kernelbrand/sdk";
import { writeExtensionRuntimeConfig } from "@kernelbrand/storage";
import { expect, it } from "vitest";
import { createDefaultDaemonRuntime, createUnifiedDaemonHttpApp } from "./index.js";

it("activates a project skill from authenticated WebChat, keeps arguments in the user lane, and restricts resource access by session and revision", async () => {
  const directory = mkdtempSync(join(tmpdir(), "kernelbrand-webchat-skill-"));
  const instance = join(directory, "skills.agent");
  const workspace = join(realpathSync.native(directory), "workspace");
  const skillDir = join(workspace, ".agents", "skills", "fixture-review");
  const skillFile = join(skillDir, "SKILL.md");
  const manual = `---
name: fixture-review
description: Review a fixture using a local rubric.
allowed-tools:
  - workspace.read_file
  - workspace.write_file
---
Fixture review for $ARGUMENTS
`;
  const args = "Compare A and B.";
  const packageId = "carrier:skill:project.skill.fixture-review";
  const resource = "references/rubric.md";
  const modelPackage = "fixture.webchat-skills";
  const token = "fixture-webchat-owner";
  mkdirSync(join(skillDir, "references"), { recursive: true });
  writeFileSync(skillFile, manual);
  writeFileSync(join(skillDir, "references", "rubric.md"), "Fixture reference content");
  writeExtensionRuntimeConfig(instance, "builtin.workspace-tools", {
    workspace_root: workspace,
    owner_webchat_tools: "workspace.read_file",
    workspace_skill_grants_json: JSON.stringify({
      root: workspace,
      skills: [{ path: ".agents/skills/fixture-review/SKILL.md", sha256: createHash("sha256").update(manual).digest("hex") }]
    })
  }, { facets: ["agent.tool_provider", "agent.context_contributor", "console.config_schema"], enabled: true });
  const runtime = createDefaultDaemonRuntime({ instanceDir: instance, ownerMasterToken: token, dialogueModelPackageId: modelPackage });
  let phase: "initial" | "separate" | "revoked" | "rediscovered" = "initial";
  try {
    runtime.extensionHost.mountPackage({
      manifest: {
        manifest_version: "2.0.0", extension_id: modelPackage, version: "1", author: "fixture", display_name: "WebChat skills model",
        carrier_kind: "native_code_plugin", facets: [agentModelAdapterFacet.id],
        permissions: { read_blackboard_domains: [], propose_mutation_domains: [], max_audience_scope: "only_owner", network_access: false }
      },
      activate(scope) {
        scope.contributeFacet(agentModelAdapterFacet, {
          capabilities: { tools: true, structuredOutput: false },
          async *model(request) {
            const receipts = request.rounds.flatMap(round => round.receipts);
            const developer = request.prompt.developer.join("\n");
            const observations = request.prompt.observations.map(observation => observation.content).join("\n");
            expect(request.tools.map(tool => tool.name)).not.toContain("workspace.write_file");
            expect(developer).not.toContain(args);
            if (phase === "initial") {
              expect(developer).toContain("Fixture review for [arguments from the current user message]");
              expect(request.prompt.users).toContain(args);
            } else {
              expect(developer).not.toContain("Fixture review");
              if (phase === "rediscovered") expect(observations).toContain("Edited fixture review");
              else expect(observations).not.toContain("Edited fixture review");
            }
            if (!receipts.length) {
              yield { kind: "tool", name: "agent.read_skill_resource", id: "skill-resource", input: { packageId, path: resource } };
              return;
            }
            expect(receipts[0]?.result).toMatchObject(phase === "initial" || phase === "rediscovered"
              ? { status: "verified", value: { text: "Fixture reference content" } }
              : { status: "failed", error: "Skill resource unavailable in this scope" });
            yield { kind: "delta", text: "Skill path checked." };
          }
        });
      }
    });
    const app = createUnifiedDaemonHttpApp(runtime);
    await runtime.refreshCapabilities();
    const headers = { "x-kernelbrand-owner-token": token, "x-kernelbrand-channel-id": "builtin.webchat", "content-type": "application/json" };
    const path = "/protocol/v0/channel/runs";
    const run = async (thread: string, text: string) => {
      const requestId = randomUUID();
      const result = await app.request(path, { method: "POST", headers, body: JSON.stringify({ requestId, thread, text, mode: "live" }) });
      expect(result.status).toBe(200);
      const stream = await result.text();
      const deltas = stream.split("\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)))
        .filter(event => event.type === "text-delta").map(event => event.delta);
      expect(deltas.join(""), stream).toBe("Skill path checked.");
      await app.request(`${path}/${requestId}/receipt`, { method: "POST", headers,
        body: JSON.stringify({ mode: "live", spokenCharOffset: "Skill path checked.".length }) });
    };
    await run("review", "/fixture-review " + args);
    phase = "separate";
    await run("separate", "Read the rubric.");
    writeFileSync(skillFile, manual.replace("Fixture review for", "Edited fixture review for"));
    phase = "revoked";
    await run("review", "Read the rubric again.");
    phase = "rediscovered";
    await run("review", "/fixture-review Inspect the new version.");
  } finally {
    await runtime.close();
    rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}, 20_000);
