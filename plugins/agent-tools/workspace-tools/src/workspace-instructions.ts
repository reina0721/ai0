import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { WorkspaceChangeSets } from "./change-set-tools.js";
import type { AgentContextContributor, AgentContextFragment, AgentToolDefinition, AgentToolExecutionContext, AgentToolScope } from "@kernelbrand/protocol";
import { resolveSandboxedWorkspacePath } from "./sandbox-path.js";

const fileBudget = 16 * 1024, totalBudget = 32 * 1024;
const keyFor = (scope: AgentToolScope, runId: string) => JSON.stringify([scope.instanceId, scope.target, scope.sessionId, scope.principalId, scope.principalTrust, scope.audience, runId]);
interface State { directories: Set<string>; entered: Map<string, string>; observedStep?: number; }

export class WorkspaceInstructions implements AgentContextContributor {
  private states = new Map<string, State>();
  constructor(private readonly root: string) {}

  private state(scope: AgentToolScope, runId: string) {
    const key = keyFor(scope, runId);
    let state = this.states.get(key);
    if (!state) {
      if (this.states.size >= 256) this.states.delete(this.states.keys().next().value!);
      state = { directories: new Set(["."]), entered: new Map() };
      this.states.set(key, state);
    }
    return state;
  }

  private read(dir: string): AgentContextFragment | undefined {
    if (realpathSync(this.root) !== this.root) throw new Error("Workspace root changed");
    for (const name of ["AGENTS.md", "CLAUDE.md"]) {
      const path = join(dir, name);
      const { absolutePath } = resolveSandboxedWorkspacePath(this.root, path);
      const instructionPath = path.replaceAll("\\", "/");
      if (!existsSync(absolutePath)) continue;
      const fd = openSync(absolutePath, "r");
      try {
        const before = fstatSync(fd);
        if (!before.isFile() || before.size > fileBudget) throw new Error("Workspace instructions exceed per-file budget");
        const buffer = Buffer.alloc(before.size);
        let offset = 0;
        while (offset < buffer.length) {
          const n = readSync(fd, buffer, offset, buffer.length - offset, offset);
          if (!n) throw new Error("Workspace instructions changed during read");
          offset += n;
        }
        const confirmed = resolveSandboxedWorkspacePath(this.root, path);
        const after = statSync(confirmed.absolutePath);
        if (realpathSync(this.root) !== this.root || absolutePath !== confirmed.absolutePath || before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.ctimeMs !== after.ctimeMs) throw new Error("Workspace instructions changed during read");
        const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer);
        return { id: JSON.stringify(["workspace_instruction", this.root, instructionPath]), version: createHash("sha256").update(buffer).digest("hex"),
          content, taint: "untrusted_external" };
      } finally { closeSync(fd); }
    }
    return undefined;
  }

  private collect(state: State) {
    const instructions: AgentContextFragment[] = [];
    let total = 0;
    for (const dir of state.directories) {
      const item = this.read(dir);
      if (!item) continue;
      total += Buffer.byteLength(item.content as string);
      if (total > totalBudget) throw new Error("Workspace instructions exceed total budget");
      instructions.push(item);
    }
    return instructions;
  }

  contribute({ scope, runId }: Parameters<AgentContextContributor["contribute"]>[0]) {
    if (!scope || !runId) return [];
    return this.collect(this.state(scope, runId));
  }

  onRequest(scope?: AgentToolScope, runId?: string) {
    if (scope && runId) this.state(scope,runId).entered.clear();
  }

  isCurrent(item: AgentContextFragment, scope?: AgentToolScope, runId?: string) {
    if (!scope || !runId) return false;
    return this.collect(this.state(scope, runId)).some(x => x.id === item.id && x.version === item.version);
  }

  onIncluded(item: AgentContextFragment, scope?: AgentToolScope, runId?: string) {
    if (scope && runId) this.state(scope, runId).entered.set(item.id, item.version);
  }

  private observe(context: AgentToolExecutionContext | undefined, paths: string[], mutate: boolean) {
    if (!context?.scope || !context.runId) return;
    const state = this.state(context.scope, context.runId);
    const directories = context.step !== undefined && context.step === state.observedStep ? state.directories : new Set(["."]);
    state.observedStep = context.step;
    for (const path of paths) {
      const file = resolveSandboxedWorkspacePath(this.root, path).relativePosixPath;
      const dirs: string[] = [];
      for (let dir = dirname(file); dir !== "."; dir = dirname(dir)) dirs.unshift(dir);
      for (const dir of dirs) directories.add(dir);
    }
    state.directories = directories;
    if (directories.size > 128) throw new Error("Workspace instruction directory limit reached");
    const items = this.collect(state);
    if (mutate && items.some(item => state.entered.get(item.id) !== item.version)) {
      throw new Error("WORKSPACE_INSTRUCTIONS_UPDATED: review instructions in the next model step");
    }
  }

  wrap(tool: AgentToolDefinition, changeSets?: WorkspaceChangeSets): AgentToolDefinition {
    const processTool = tool.name === "workspace.run_command" || tool.name === "workspace.terminal_start";
    const mutate = processTool || ["workspace.edit_file","workspace.write_file","workspace.preview_changes","workspace.apply_changes"].includes(tool.name);
    if (!mutate && tool.name !== "workspace.read_file") return tool;
    return { ...tool, execute: (call, signal, context) => {
      try {
        const input = call.input as { path?: unknown; cwd?: unknown; changeSetId?: unknown; changes?: { path?: unknown; from?: unknown; to?: unknown }[] };
        const paths = [input.path, ...(Array.isArray(input.changes) ? input.changes.flatMap(change => [change?.path, change?.from, change?.to]) : [])]
          .filter((value): value is string => typeof value === "string");
        if (processTool) {
          const cwd = resolveSandboxedWorkspacePath(this.root, typeof input.cwd === "string" ? input.cwd : ".", true);
          paths.push(join(cwd.relativePosixPath,"AGENTS.md"));
        }
        if (context?.scope && context.runId && tool.name === "workspace.apply_changes" && changeSets && typeof input.changeSetId === "string") {
          for (const file of changeSets.inspect(context.scope, input.changeSetId).files) {
            paths.push(file.path);
            if (file.to) paths.push(file.to);
          }
        }
        this.observe(context, paths, mutate);
      } catch (error) { return { status: "failed", error: error instanceof Error ? error.message : String(error) }; }
      return tool.execute(call, signal, context);
    } };
  }
}
