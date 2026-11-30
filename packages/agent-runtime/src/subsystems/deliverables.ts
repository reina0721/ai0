import {
  agentToolProviderFacet,
  type AgentBindings,
  type AgentOptions,
  type AgentRunResult,
  type StepJournalPort
} from "@kernelbrand/agent-core";
import {
  PresentDeliverableInputSchema,
  PresentedFileSchema,
  TaintLevelSchema,
  sameAgentToolScope,
  type AgentPromptInput,
  type AgentToolDefinition,
  type AgentToolScope,
  type PresentedFile,
  type SuspendedTurnCheckpoint,
  type TaintLevel,
  type WorkspaceEvidencePort,
  type WorkspaceMentionDigest,
  type WorkspaceTurnBaseline
} from "@kernelbrand/protocol";
import { SuspendedTurnDependencyError } from "./composed-checkpoints.js";

const input = PresentDeliverableInputSchema;
const scopeKey = (scope: AgentToolScope, runId: string) =>
  JSON.stringify([scope.instanceId, scope.target, scope.sessionId, scope.principalId, scope.principalTrust, scope.audience, runId]);
const fileMention = (fragment: AgentPromptInput) => fragment.source === "workspace.file_mention";
const stricterTaint = (current: TaintLevel, taint?: TaintLevel) =>
  taint && TaintLevelSchema.options.indexOf(taint) > TaintLevelSchema.options.indexOf(current) ? taint : current;

type Active = {
  scope: AgentToolScope;
  signal: AbortSignal;
  get: (taint?: TaintLevel) => WorkspaceEvidencePort | undefined;
};

function journalWithBaseline(journal: StepJournalPort, before: WorkspaceTurnBaseline): StepJournalPort {
  return {
    appendStep: journal.appendStep.bind(journal),
    loadSteps: journal.loadSteps.bind(journal),
    loadSuspendedCheckpoint: journal.loadSuspendedCheckpoint?.bind(journal),
    deleteSuspendedCheckpoint: journal.deleteSuspendedCheckpoint?.bind(journal),
    claimSuspendedCheckpoint: journal.claimSuspendedCheckpoint?.bind(journal),
    releaseSuspendedCheckpoint: journal.releaseSuspendedCheckpoint?.bind(journal),
    saveSuspendedResult: journal.saveSuspendedResult?.bind(journal),
    loadSuspendedResult: journal.loadSuspendedResult?.bind(journal),
    saveSuspendedCheckpoint: cp => journal.saveSuspendedCheckpoint?.({ ...cp, workspaceBaseline: before })
  };
}

function resumeMentions(checkpoint: SuspendedTurnCheckpoint): WorkspaceMentionDigest[] {
  const digests = new Map<string, string>();
  for (const fragment of checkpoint.inputs.filter(fileMention)) {
    let path: unknown;
    try {
      path = typeof fragment.content === "string" ? JSON.parse(fragment.content)?.path : undefined;
    } catch { /* Unattributable file content is rejected below. */ }
    if (typeof path !== "string" || !path) throw new SuspendedTurnDependencyError("Workspace mention path is unavailable");
    const sha256 = fragment.version;
    if (!sha256 || !/^[a-f0-9]{64}$/u.test(sha256) || (digests.has(path) && digests.get(path) !== sha256)) {
      throw new SuspendedTurnDependencyError("Workspace mention digest is unavailable");
    }
    digests.set(path, sha256);
    if (digests.size > 8) throw new SuspendedTurnDependencyError("Workspace mention limit exceeded");
  }
  return [...digests].map(([path, sha256]) => ({ path, sha256 }));
}

export class TurnDeliverables {
  private readonly active = new Map<string, Active>();
  readonly tool: AgentToolDefinition = {
    name: "agent.present_deliverable",
    description: "Register an existing workspace file in this turn's delivery, with a verified digest and optional title.",
    capabilityRisk: "read_only_safe",
    inputSchema: {
      parse: (value) => input.parse(value),
      jsonSchema: {
        type: "object",
        required: ["path"],
        additionalProperties: false,
        properties: {
          path: { type: "string" },
          title: { type: "string" },
          description: { type: "string" }
        }
      }
    },
    resultSchema: { parse: (value) => PresentedFileSchema.parse(value), jsonSchema: { type: "object" } },
    execute: async (call, signal, ctx) => {
      try {
        const key = ctx?.runId && ctx.scope && scopeKey(ctx.scope, ctx.runId);
        const owner = key && this.active.get(key);
        if (!key || !owner || !ctx?.scope || ctx.audience !== owner.scope.audience || !sameAgentToolScope(owner.scope, ctx.scope)) {
          throw new Error("No authorized workspace turn");
        }
        const port = owner.get(ctx.activeTurnTaint);
        if (!port) throw new Error("Workspace read permission expired");
        const args = input.parse(call.input);
        const file = await port.inspect(args.path, AbortSignal.any([signal, owner.signal]));
        if (this.active.get(key) !== owner || !owner.get(ctx.activeTurnTaint)) throw new Error("Workspace read permission expired");
        return { status: "verified", value: { ...args, ...file } };
      } catch (error) {
        signal.throwIfAborted();
        return { status: "failed", error: error instanceof Error ? error.message : String(error) };
      }
    },
    project: value => value
  };

  async run(
    text: string,
    options: AgentOptions,
    execute: (opts: AgentOptions) => Promise<AgentRunResult>,
    checkpoint?: SuspendedTurnCheckpoint
  ) {
    const bindings = options.bindings;
    const scope = bindings?.toolScope && Object.freeze({ ...bindings.toolScope });
    const { runId } = options;
    const savedWorkspace = Boolean(checkpoint?.workspaceBaseline || checkpoint?.inputs.some(fileMention));
    const stale = () => checkpoint
      ? new SuspendedTurnDependencyError("Workspace root, file mention or read permission expired")
      : new Error("Workspace read permission expired");
    const initialTaint = [bindings?.initialTaint, checkpoint?.activeTaint, checkpoint?.recoveryContext?.activeTaint]
      .reduce<TaintLevel>(stricterTaint, "trusted_owner");
    if (checkpoint && ((runId !== undefined && checkpoint.runId !== runId) ||
      (checkpoint.recoveryContext?.toolScope && (!scope || !sameAgentToolScope(checkpoint.recoveryContext.toolScope, scope))))) throw stale();
    const grant = bindings && scope && this.pin(bindings, scope, initialTaint);
    if (!grant || !scope || !runId) {
      if (savedWorkspace) throw stale();
      return execute(options);
    }
    const { port } = grant;
    if (savedWorkspace && (!port.rootId || !port.rootDigest || !port.isCurrent)) throw stale();
    const key = scopeKey(scope, runId);
    if (this.active.has(key)) throw new Error("Workspace run ID already active");
    const lease = grant.lease();
    const signal = AbortSignal.any([options.signal, lease.signal]);
    let resumeDigests: readonly WorkspaceMentionDigest[] = [];
    let ready = false;
    const live = (taint?: TaintLevel) => !signal.aborted && grant.live(stricterTaint(initialTaint, taint), resumeDigests);
    const active: Active = { scope, signal, get: taint => ready && live(taint) ? port : undefined };
    this.active.set(key, active);
    try {
      const ownerInput = options.inputs.some(fragment => fragment.role === "user") && initialTaint !== "untrusted_external";
      const mentions = checkpoint || !ownerInput ? [] : await port.mentions(text, signal);
      if (!live()) throw stale();
      const saved = checkpoint?.workspaceBaseline;
      if (saved && (saved.rootId !== port.rootId || (saved.rootDigest && saved.rootDigest !== port.rootDigest))) throw stale();
      const before = saved
        ? { ...saved, rootDigest: port.rootDigest }
        : await port.snapshot(signal);
      if (!live()) throw stale();
      if (checkpoint) {
        const digests = resumeMentions(checkpoint);
        for (const digest of digests) {
          let file;
          try { file = await port.inspect(digest.path, signal); }
          catch { options.signal.throwIfAborted(); throw stale(); }
          if (file.path !== digest.path || file.sha256 !== digest.sha256 || !live()) throw stale();
        }
        resumeDigests = digests;
      }
      if (!live()) throw stale();
      ready = true;
      const journal = options.stepJournal;
      const result = await execute({
        ...options,
        signal,
        inputs: [...options.inputs, ...mentions],
        ...(bindings && checkpoint ? { bindings: {
          ...bindings,
          allowsTool: (packageId, name, meta) =>
            (packageId !== "builtin.workspace-tools" || live(meta.activeTurnTaint)) &&
            bindings.allowsTool?.(packageId, name, meta) === true
        } } : {}),
        historyCanSend: () => options.historyCanSend?.() !== false && live(),
        stepJournal: journal && journalWithBaseline(journal, before)
      });
      if (result.suspendedCheckpoint) {
        result.suspendedCheckpoint = { ...result.suspendedCheckpoint, workspaceBaseline: before };
        return result;
      }
      if (!live()) return result;
      const files = new Map<string, PresentedFile>();
      for (const round of result.rounds) {
        for (const { call, result: receipt } of round.receipts) {
          if (call.name !== this.tool.name || receipt.status !== "verified") continue;
          const parsed = PresentedFileSchema.safeParse(receipt.value);
          if (!parsed.success) continue;
          try {
            const current = await port.inspect(parsed.data.path, signal);
            files.set(current.path, { ...parsed.data, ...current });
          } catch {
            options.signal.throwIfAborted();
            files.delete(parsed.data.path);
          }
        }
      }
      if (!live()) return result;
      const changes = await port.compare(before, signal);
      if (live() && (changes.partial || changes.changes.length || files.size)) {
        result.deliverables = { files: [...files.values()], ...changes };
      }
      return result;
    } catch (error) {
      options.signal.throwIfAborted();
      if (!live()) throw stale();
      throw error;
    } finally {
      this.active.delete(key);
      lease.dispose();
    }
  }

  private pin(bindings: AgentBindings, scope: AgentToolScope, taint: TaintLevel) {
    if (scope.audience !== "only_owner" || scope.principalTrust !== "owner_verified") return;
    const { host } = bindings;
    const entries = host.listFacets(agentToolProviderFacet).filter(entry => entry.packageId === "builtin.workspace-tools");
    const [entry] = entries;
    if (!entry || entries.length !== 1) return;
    const read = (activeTurnTaint: TaintLevel) => {
      if (!bindings.toolScope || !sameAgentToolScope(bindings.toolScope, scope) || bindings.host !== host ||
        (bindings.audience ?? "only_owner") !== scope.audience || !host.listFacets(agentToolProviderFacet).includes(entry) ||
        !host.allowsAudienceScope(entry.packageId, scope.audience, entry.facetId)) return;
      if (bindings.allowsTool?.(entry.packageId, "workspace.read_file", {
        capabilityRisk: "read_only_safe", activeTurnTaint
      }) !== true) return;
      return host.invokeFacet(entry, implementation => implementation.workspaceEvidence?.(scope));
    };
    const port = read(taint);
    if (!port) return;
    return {
      port,
      lease: () => host.leaseFacet(entry),
      live: (activeTurnTaint: TaintLevel, mentions: readonly WorkspaceMentionDigest[]) => {
        const current = read(activeTurnTaint);
        return Boolean(current &&
          (port.rootId === undefined || current.rootId === port.rootId && current.rootDigest === port.rootDigest) &&
          port.isCurrent?.(mentions) !== false);
      }
    };
  }
}

