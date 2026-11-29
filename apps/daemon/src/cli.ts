import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { GOLDEN_REGRESSION_SCENARIO_V1, runScenarioPlaybook } from "./scenario-runner.js";
import { createDefaultDaemonRuntime } from "./index.js";
import { createUnifiedDaemonHttpServer } from "./daemon-http.js";

export { createUnifiedDaemonHttpApp, createUnifiedDaemonHttpServer, type DaemonHttpServerOptions } from "./daemon-http.js";

function parsePortArg(argv: readonly string[]): number | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--port" && argv[i + 1]) {
      const parsed = Number(argv[i + 1]);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    } else if (arg?.startsWith("--port=")) {
      const parsed = Number(arg.slice("--port=".length));
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  return undefined;
}

async function runCli(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  const args = new Set(rawArgs);
  if (args.has("--run-golden-scenario")) {
    const report = await runScenarioPlaybook(GOLDEN_REGRESSION_SCENARIO_V1);
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.passed ? 0 : 1;
    return;
  }

  const host = process.env.AI0_HOST ?? "127.0.0.1";
  const port = parsePortArg(rawArgs) ?? Number(process.env.AI0_PORT ?? 4173);
  const instanceDir = process.env.AI0_INSTANCE_DIR?.trim() || undefined;
  const instancesRoot = process.env.AI0_AGENTS_ROOT?.trim() || "agents";
  const allowDeterministicSandbox = process.env.AI0_TEST_DETERMINISTIC_MODEL === "1";
  const ownerMasterToken = process.env.AI0_OWNER_TOKEN ?? "ai0-local-owner-dev-token";
  const llmApiKey = process.env.AI0_LLM_API_KEY?.trim() || undefined;
  const runtime = createDefaultDaemonRuntime({
    capturePromptBodies: process.env.AI0_CAPTURE_PROMPT_BODIES === "1",
    dialogueModelPackageId: process.env.AI0_DIALOGUE_MODEL_PACKAGE || undefined,
    ...(instanceDir ? { instanceDir } : {}),
    instancesRoot,
    ownerMasterToken,
    allowDeterministicSandbox,
    llmConfig: llmApiKey
      ? {
          provider:
            (process.env.AI0_LLM_PROVIDER as "openai-compatible" | "anthropic" | "ollama") ??
            "openai-compatible",
          baseUrl: process.env.AI0_LLM_BASE_URL,
          apiKey: llmApiKey,
          model: process.env.AI0_LLM_MODEL
        }
      : undefined
  });

  const server = createUnifiedDaemonHttpServer(runtime);
  server.listen(port, host, () => {
    console.log(
      [
        "============================================================",
        " ai0 — Universal Agent Microkernel Daemon (Hono + WS PeerBus)",
        ` API & Dual-Plane Gateway:     http://${host}:${port}`,
        ` Active Agent Instance:        ${runtime.hasActiveInstance ? runtime.instanceDir : "uninstantiated"}`,
        ` Channel A Protocol Bridge:    POST /protocol/v0/channel/* & WS /protocol/v0/ws`,
        ` Channel B Admin API:          /api/admin/v1/*`,
        "============================================================"
      ].join("\n")
    );
  });

  let closing = false;
  const shutdown = (): void => {
    if (closing) return;
    closing = true;
    server.close();
    void runtime.close().then(() => process.exit(0), error => {
      process.stderr.write(`Daemon shutdown failed: ${String(error)}\n`);
      process.exit(1);
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void runCli();
}
