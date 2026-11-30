import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { join, resolve } from "node:path";
import { resolveProductDataDirectory } from "../../../scripts/data-directory.mjs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadProductConfig } from "../../../scripts/product-config.mjs";
import { UpstreamModelClient, type LlmProviderConfig } from "@kernelbrand/model-providers";
import { workspaceInstructionGrant } from "./workspace-instruction-grant.js";
import { createUniversalAgent, type ComposedAgentRuntime } from "@kernelbrand/agent-runtime";
import { resolveHostChatProvider } from "./runtime-provider.js";
import { createUpstreamAgentAdapter } from "./upstream-agent-adapter.js";
import { deliverCliTurn } from "./cli-tool-approval.js";
import { openCliHistory, validateCliHistoryPath } from "./cli-history.js";
import type { AgentModelAdapter } from "@kernelbrand/protocol";
import { discoverAndMountExtensions, ExtensionCoreHost, parseWorkspaceSkillGrants, refreshHeadlessSkills } from "@kernelbrand/sdk";
import {
  getHostInfrastructureFilePath,
  readHostInfrastructureConfig
} from "@kernelbrand/storage";

export interface StandaloneCliArgs {
  readonly workspace: string;
  readonly prompt?: string;
  readonly allowCommand: boolean;
  readonly maxRunTokens?: number;
  readonly dockerImage?: string;
  readonly dockerWslDistribution?: string;
  readonly readOnly: boolean;
  readonly enableWeb: boolean;
  readonly sandbox: boolean;
  readonly skillsDir?: string;
  readonly skillGrantsPath?: string;
  readonly preactivatedSkills: readonly string[];
  readonly mcpConfigPath?: string;
  readonly lspConfigPath?: string;
  readonly historyDb?: string;
  readonly sessionName?: string;
  readonly trustedRootInstruction?: { path: "AGENTS.md" | "CLAUDE.md"; sha256: string };
  readonly searchUrl?: string;
  readonly model?: string;
  readonly baseUrl?: string;
  readonly provider?: "openai-compatible" | "anthropic" | "ollama";
}

export function parseAgentCliArgs(argv: readonly string[], cwd = process.cwd()): StandaloneCliArgs {
  let workspace = cwd;
  let prompt: string | undefined;
  let allowCommand = false;
  let maxRunTokens: number | undefined;
  let dockerImage: string | undefined;
  let dockerWslDistribution: string | undefined;
  let readOnly = false;
  let enableWeb = false;
  let sandbox = false;
  let skillsDir: string | undefined;
  let skillGrantsPath: string | undefined;
  const preactivatedSkills: string[] = [];
  let mcpConfigPath: string | undefined;
  let lspConfigPath: string | undefined;
  let historyDb: string | undefined;
  let sessionName: string | undefined;
  let trustedRootInstruction: StandaloneCliArgs["trustedRootInstruction"];
  let searchUrl: string | undefined;
  let model: string | undefined;
  let baseUrl: string | undefined;
  let provider: StandaloneCliArgs["provider"];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--workspace" && argv[i + 1]) {
      workspace = resolve(cwd, argv[++i]!);
    } else if (arg.startsWith("--workspace=")) {
      workspace = resolve(cwd, arg.slice("--workspace=".length));
    } else if (arg === "--prompt" && argv[i + 1]) {
      prompt = argv[++i]!;
    } else if (arg.startsWith("--prompt=")) {
      prompt = arg.slice("--prompt=".length);
    } else if (arg === "--skills-dir" && argv[i + 1]) {
      skillsDir = resolve(cwd, argv[++i]!);
    } else if (arg.startsWith("--skills-dir=")) {
      skillsDir = resolve(cwd, arg.slice("--skills-dir=".length));
    } else if (arg === "--skill-grants" || arg.startsWith("--skill-grants=")) {
      skillGrantsPath = resolve(cwd, cliValue("--skill-grants", arg.includes("=") ? arg.slice("--skill-grants=".length) : argv[++i]));
    } else if (arg === "--skill" && argv[i + 1]) {
      preactivatedSkills.push(argv[++i]!.trim());
    } else if (arg.startsWith("--skill=")) {
      preactivatedSkills.push(arg.slice("--skill=".length).trim());
    } else if (arg === "--mcp-config" && argv[i + 1]) {
      mcpConfigPath = resolve(cwd, argv[++i]!);
    } else if (arg.startsWith("--mcp-config=")) {
      mcpConfigPath = resolve(cwd, arg.slice("--mcp-config=".length));
    } else if (arg === "--lsp-config" || arg.startsWith("--lsp-config=")) {
      lspConfigPath = resolve(cwd, cliValue("--lsp-config", arg.includes("=") ? arg.slice("--lsp-config=".length) : argv[++i]));
    } else if (arg === "--max-run-tokens" || arg.startsWith("--max-run-tokens=")) {
      maxRunTokens = Number(cliValue("--max-run-tokens", arg.includes("=") ? arg.slice("--max-run-tokens=".length) : argv[++i]));
      if (!Number.isSafeInteger(maxRunTokens) || maxRunTokens < 1) throw new Error("--max-run-tokens requires a positive integer");
    } else if (arg === "--history-db" || arg.startsWith("--history-db=")) {
      historyDb = resolve(cwd, cliValue("--history-db", arg.includes("=") ? arg.slice("--history-db=".length) : argv[++i]));
    } else if (arg === "--session" || arg.startsWith("--session=")) {
      sessionName = cliValue("--session", arg.includes("=") ? arg.slice("--session=".length) : argv[++i]);
      if (sessionName.length > 80 || /[\x00-\x1f]/u.test(sessionName)) throw new Error("Invalid CLI session name");
    } else if (arg === "--trust-root-instructions" || arg.startsWith("--trust-root-instructions=")) {
      const value = cliValue("--trust-root-instructions",
        arg.includes("=") ? arg.slice("--trust-root-instructions=".length) : argv[++i]);
      const match = /^(AGENTS\.md|CLAUDE\.md):([a-fA-F0-9]{64})$/u.exec(value);
      if (!match) throw new Error("--trust-root-instructions requires AGENTS.md or CLAUDE.md followed by its SHA-256 digest");
      trustedRootInstruction = { path: match[1] as "AGENTS.md" | "CLAUDE.md", sha256: match[2]!.toLowerCase() };
    } else if (arg === "--search-url" && argv[i + 1]) {
      searchUrl = argv[++i]!.trim();
    } else if (arg.startsWith("--search-url=")) {
      searchUrl = arg.slice("--search-url=".length).trim();
    } else if (arg === "--model" && argv[i + 1]) {
      model = argv[++i]!;
    } else if (arg.startsWith("--model=")) {
      model = arg.slice("--model=".length);
    } else if (arg === "--base-url" && argv[i + 1]) {
      baseUrl = argv[++i]!;
    } else if (arg.startsWith("--base-url=")) {
      baseUrl = arg.slice("--base-url=".length);
    } else if (arg === "--provider" && argv[i + 1]) {
      const val = argv[++i]!;
      if (val === "openai-compatible" || val === "anthropic" || val === "ollama") provider = val;
    } else if (arg === "--allow-command") {
      allowCommand = true;
    } else if (arg === "--docker-image" && argv[i + 1]) {
      dockerImage = argv[++i]!.trim();
    } else if (arg.startsWith("--docker-image=")) {
      dockerImage = arg.slice("--docker-image=".length).trim();
    } else if (arg === "--docker-wsl-distribution" && argv[i + 1]) {
      dockerWslDistribution = argv[++i]!.trim();
    } else if (arg.startsWith("--docker-wsl-distribution=")) {
      dockerWslDistribution = arg.slice("--docker-wsl-distribution=".length).trim();
    } else if (arg === "--read-only") {
      readOnly = true;
    } else if (arg === "--enable-web") {
      enableWeb = true;
    } else if (arg === "--sandbox") {
      sandbox = true;
    }
  }

  return {
    workspace,
    ...(prompt !== undefined ? { prompt } : {}),
    allowCommand,
    ...(maxRunTokens && { maxRunTokens }),
    ...(dockerImage ? { dockerImage } : {}),
    ...(dockerWslDistribution ? { dockerWslDistribution } : {}),
    readOnly,
    enableWeb,
    sandbox,
    ...(skillsDir ? { skillsDir } : {}),
    ...(skillGrantsPath ? { skillGrantsPath } : {}),
    preactivatedSkills: preactivatedSkills.filter(Boolean),
    ...(mcpConfigPath ? { mcpConfigPath } : {}),
    ...(lspConfigPath ? { lspConfigPath } : {}),
    ...(historyDb ? { historyDb } : {}),
    ...(sessionName ? { sessionName } : {}),
    ...(trustedRootInstruction ? { trustedRootInstruction } : {}),
    ...(searchUrl ? { searchUrl } : {}),
    ...(model ? { model } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(provider ? { provider } : {})
  };
}

function cliValue(option: string, value: string | undefined) {
  if (!value?.trim() || value.startsWith("--")) throw new Error(option + " requires a value");
  return value.trim();
}

function createSandboxFallbackAdapter(): AgentModelAdapter {
  return {
    capabilities: { tools: true, structuredOutput: true },
    async *model({ tools, rounds, messages, prompt }) {
      const listTool = tools.find((t) => t.name === "workspace.list_directory");
      if (rounds.length === 0 && listTool) {
        yield { kind: "tool", id: "cli_sandbox_ls", name: listTool.name, input: { maxDepth: 2 } };
        yield { kind: "finish" };
        return;
      }
      const listed = rounds[0]?.receipts[0]?.result;
      let userPrompt = "";
      for (const m of messages) {
        if (m.role === "user" && "content" in m && typeof m.content === "string") {
          userPrompt = m.content;
        }
      }
      const hasManual = prompt.observations.some((obs) => obs.content.includes("SOP") || obs.content.length > 0);
      const summary =
        listed && listed.status === "verified"
          ? `[Sandbox CLI Agent] Prompt="${userPrompt}" | SkillManualBound=${String(hasManual)} | Workspace entries=${JSON.stringify(listed.value)}`
          : `[Sandbox CLI Agent] Prompt="${userPrompt}" | SkillManualBound=${String(hasManual)}`;
      yield { kind: "delta", text: summary };
      yield { kind: "finish" };
    }
  };
}

function resolveCliModelAdapter(args: StandaloneCliArgs): AgentModelAdapter {
  if (args.sandbox) {
    return createSandboxFallbackAdapter();
  }

  const envApiKey =
    process.env.KERNELBRAND_API_KEY?.trim() ||
    process.env.OPENAI_API_KEY?.trim() ||
    process.env.ANTHROPIC_API_KEY?.trim();
  const envProvider: StandaloneCliArgs["provider"] =
    args.provider ??
    (process.env.ANTHROPIC_API_KEY && !process.env.OPENAI_API_KEY && !process.env.KERNELBRAND_API_KEY
      ? "anthropic"
      : undefined);

  if (envApiKey || args.provider === "ollama") {
    const modelId =
      args.model ??
      process.env.KERNELBRAND_MODEL?.trim() ??
      (envProvider === "anthropic" ? "claude-3-5-sonnet-latest" : "gpt-4o-mini");
    const cfg: LlmProviderConfig = {
      provider: envProvider ?? "openai-compatible",
      ...(args.baseUrl ?? process.env.KERNELBRAND_BASE_URL ? { baseUrl: args.baseUrl ?? process.env.KERNELBRAND_BASE_URL } : {}),
      ...(envApiKey ? { apiKey: envApiKey } : {}),
      model: modelId
    };
    return createUpstreamAgentAdapter(new UpstreamModelClient(cfg), modelId);
  }

  // Strictly read-only lookup against host infrastructure (never creates or mutates agents/host/*).
  try {
    const hostDir = join(resolveProductDataDirectory(), "agents", "host");
    if (existsSync(getHostInfrastructureFilePath(hostDir))) {
      const infra = readHostInfrastructureConfig(hostDir);
      const config = resolveHostChatProvider(infra, hostDir)?.config;
      if (config?.model) {
        const modelId = args.model ?? config.model;
        return createUpstreamAgentAdapter(new UpstreamModelClient({ ...config, baseUrl: args.baseUrl ?? config.baseUrl, model: modelId }), modelId);
      }
    }
  } catch {
    // Fall through to explicit configuration error below.
  }

  throw new Error(
    "No LLM provider configured. Set KERNELBRAND_API_KEY / OPENAI_API_KEY, configure a host provider, or pass --sandbox for deterministic local verification."
  );
}

export async function createStandaloneCliAgent(
  args: StandaloneCliArgs,
  options: { adapter?: AgentModelAdapter; agentToolsDir?: string; builtinSkillsDir?: string; enableUserQuestions?: boolean } = {}
) {
  const historyPath = args.historyDb ? validateCliHistoryPath(args.historyDb, args.workspace) : undefined;
  const adapter = options.adapter ?? resolveCliModelAdapter(args);
  const host = new ExtensionCoreHost();
  const defaultAgentToolsDir =
    options.agentToolsDir ?? resolve(fileURLToPath(new URL("../../../plugins/agent-tools", import.meta.url)));
  const defaultBuiltinSkillsDir =
    options.builtinSkillsDir ?? resolve(fileURLToPath(new URL("../../../plugins/skills-and-mcp", import.meta.url)));

  const mcpServersJson = args.mcpConfigPath ? readFileSync(args.mcpConfigPath, "utf8") : "";
  const lspServersJson = args.lspConfigPath ? readFileSync(args.lspConfigPath, "utf8").replace(/^\uFEFF/u, "") : undefined;
  const trustedWorkspaceInstruction = args.trustedRootInstruction
    ? JSON.stringify({ root: realpathSync(args.workspace), ...args.trustedRootInstruction })
    : undefined;
  const skillOptions = {
    skillDirs: [...(args.skillsDir ? [args.skillsDir] : []), defaultBuiltinSkillsDir],
    workspaceRoot: args.workspace,
    workspaceSkillGrants: args.skillGrantsPath
      ? parseWorkspaceSkillGrants(readFileSync(args.skillGrantsPath, "utf8").replace(/^\uFEFF/u, "")) : undefined
  };

  await discoverAndMountExtensions(host, {
    pluginDirs: [defaultAgentToolsDir],
    ...skillOptions,
    configByPackageId: {
      "builtin.workspace-tools": {
        workspace_root: args.workspace,
        enable_write_edit: !args.readOnly,
        enable_command_execution: args.allowCommand,
        ...(lspServersJson !== undefined ? { lsp_servers_json: lspServersJson } : {}),
        ...(trustedWorkspaceInstruction ? { trusted_workspace_instruction: trustedWorkspaceInstruction } : {}),
        ...(args.dockerImage ? { docker_image: args.dockerImage } : {}),
        ...(args.dockerWslDistribution ? { docker_wsl_distribution: args.dockerWslDistribution } : {})
      },
      ...(args.searchUrl
        ? {
            "builtin.web-tools": {
              search_provider: "searxng",
              search_endpoint_url: args.searchUrl
            }
          }
        : {}),
      ...(mcpServersJson
        ? {
            "builtin.mcp-bridge": {
              mcp_servers_json: mcpServersJson
            }
          }
        : {})
    }
  });

  if (host.getPackage("builtin.workspace-tools")) {
    host.setPackageEnabled("builtin.workspace-tools", true);
  }
  if (lspServersJson !== undefined) {
    const workspacePackage = host.getPackage("builtin.workspace-tools");
    if (!workspacePackage || workspacePackage.lastError) {
      await host.dispose();
      throw new Error(workspacePackage?.lastError ?? "Workspace tools are unavailable for --lsp-config");
    }
  }
  if ((args.enableWeb || Boolean(args.searchUrl)) && host.getPackage("builtin.web-tools")) {
    host.setPackageEnabled("builtin.web-tools", true);
  }
  if (mcpServersJson && host.getPackage("builtin.mcp-bridge")) {
    host.setPackageEnabled("builtin.mcp-bridge", true);
  }

  let history: ReturnType<typeof openCliHistory> | undefined;
  let runtime: ComposedAgentRuntime;
  try {
    if (historyPath) history = openCliHistory(historyPath, args.sessionName ?? "default");
    runtime = createUniversalAgent({
      host,
      contextRole: workspaceInstructionGrant(host),
      adapter,
      toolRoutingMode: "direct_inline",
      enableIntrinsicTools: true,
      enableUserQuestions: options.enableUserQuestions === true,
      highRiskOwnerApproved: args.allowCommand,
      maxRunTokens: args.maxRunTokens,
      bypassPerception: true,
      bypassExpression: true,
      ...history?.options
    });

  } catch (error) {
    await host.dispose().finally(() => history?.close());
    throw error;
  }

  const session = {
    sessionId: args.sessionName ? "session:cli:" + args.sessionName : "session:cli",
    principalId: "owner:local", principalTrust: "owner_verified" as const
  };
  let activateInitialSkills = true;
  let closed: Promise<void> | undefined;
  return {
    runtime, host,
    submit(text: string, signal?: AbortSignal) {
      signal?.throwIfAborted();
      const admission = history?.admission(runtime.coordinator.getSnapshot().state_rev) ?? session;
      refreshHeadlessSkills(host, skillOptions);
      const scope = runtime.createToolScope({
        sessionId: admission.sessionId, principalId: admission.principalId ?? session.principalId,
        principalTrust: "owner_verified", audience: "only_owner"
      });
      if (activateInitialSkills) {
        for (const skillId of args.preactivatedSkills) runtime.activateSkill(skillId, scope.audience, scope);
        activateInitialSkills = false;
      }
      const skill = text.startsWith("/") ? runtime.activateSkillCommand(text, scope) : undefined;
      return runtime.ingest({ ...admission, text: skill?.args || text }, signal);
    },
    close() {
      return closed ??= (async () => {
        try {
          runtime.stop();
          await runtime.drainSubagents();
          await host.dispose();
        } finally {
          history?.close();
        }
      })();
    }
  };
}

export async function runAgentCli(
  argv: readonly string[],
  io: { writeOut(text: string): void; writeErr(text: string): void } = {
    writeOut: (t) => process.stdout.write(t),
    writeErr: (t) => process.stderr.write(t)
  },
  options: { adapter?: AgentModelAdapter } = {}
): Promise<number> {
  const args = parseAgentCliArgs(argv);
  const { runtime, host, submit, close } = await createStandaloneCliAgent(args, { ...options, enableUserQuestions: process.stdin.isTTY });
  const shutdown = new AbortController();

  let activeTurnAbort: AbortController | null = null;
  const onSigint = () => {
    if (activeTurnAbort && !activeTurnAbort.signal.aborted) {
      activeTurnAbort.abort(new DOMException("Interrupted by Ctrl+C", "AbortError"));
      io.writeErr("\n[Cancelled active turn]\n");
    } else {
      shutdown.abort(new DOMException("Interrupted by Ctrl+C", "AbortError"));
    }
  };

  if (args.prompt !== undefined) {
    activeTurnAbort = new AbortController();
    process.on("SIGINT", onSigint);
    try {
      const report = await submit(args.prompt, activeTurnAbort.signal);
      const rl = process.stdin.isTTY ? createInterface({ input: process.stdin, output: process.stderr }) : undefined;
      try {
        return await deliverCliTurn(runtime, host, report.cycles.at(-1), activeTurnAbort.signal, io,
          rl ? prompt => rl.question(prompt, {signal: activeTurnAbort!.signal}) : undefined);
      } finally { rl?.close(); }
    } catch (error) {
      if (activeTurnAbort.signal.aborted) return 130;
      throw error;
    } finally {
      process.removeListener("SIGINT", onSigint);
      await close();
    }
  }

  process.on("SIGINT", onSigint);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  rl.on("SIGINT", onSigint);
  io.writeOut(`${loadProductConfig().name} standalone agent ready (workspace: ${args.workspace}). Type 'exit' to quit.\n`);
  try {
    while (!shutdown.signal.aborted) {
      const line = (await rl.question("agent> ", { signal: shutdown.signal })).trim();
      if (!line) continue;
      if (line === "exit" || line === "quit") break;
      activeTurnAbort = new AbortController();
      try {
        const report = await submit(line, activeTurnAbort.signal);
        await deliverCliTurn(runtime, host, report.cycles.at(-1), activeTurnAbort.signal, io,
          prompt => rl.question(prompt, {signal: activeTurnAbort!.signal}));
      } catch (error) {
        if (activeTurnAbort.signal.aborted) continue;
        io.writeErr(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
      } finally {
        activeTurnAbort = null;
      }
    }
    return shutdown.signal.aborted ? 130 : 0;
  } catch (error) {
    if (shutdown.signal.aborted) return 130;
    throw error;
  } finally {
    process.removeListener("SIGINT", onSigint);
    rl.close();
    await close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runAgentCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    }
  );
}
