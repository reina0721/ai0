import { randomUUID } from "node:crypto";
import { agentSkillManualFacet, agentSubagentProfileFacet, agentToolProviderFacet, runAgentTurn, selectAgentModel, type AgentBindings, type AgentCore, type AgentOptions } from "@kernelbrand/agent-core";
import type { CapabilityPolicyGate, SessionGraphEngine } from "@kernelbrand/cognition-core";
import { validateJsonSchemaStructural, type ExtensionHostView } from "@kernelbrand/extension-core";
import {
  sameAgentToolScope, TaintLevelSchema, type AgentModelAdapter, type AgentOutputProfile, type AgentReplayTurn,
  type AgentSubagentProfile, type AgentToolScope, type AgentUsageLedger, type BackgroundSubagentRecord,
  type SubagentDelegationParams, type SubagentDelegationResult, type SubagentMailboxMessage, type TaintLevel
} from "@kernelbrand/protocol";
import type { ToolRoutingMode } from "../kernel/agent-loop.js";
import { INTRINSIC_TOOLS_PACKAGE_ID, type AgentActivePlan, type AgentPlanStep } from "./intrinsic-tools.js";

type StepInputs = ReturnType<NonNullable<AgentOptions["takeStepInputs"]>>;
const metadataKey = "agent.subagent@1";
const mailboxLimit = 128;
const safeIntrinsic = new Set(["agent.list_skills", "agent.activate_skill", "agent.read_skill_resource", "agent.update_plan"]);
const delegationIntrinsic = new Set(["agent.delegate_subagent", "agent.spawn_background_subagent", "agent.check_subagents",
  "agent.send_subagent_message", "agent.cancel_subagent"]);
const workspaceProcess = /^(?:workspace\.run_command|workspace\.terminal_)/;

interface ChildGrant {
  depth: number;
  maxDepth: number;
  maxSteps: number;
  profileId?: string;
  allowedPackages?: readonly string[];
  deniedPackages?: readonly string[];
  allowedTools?: readonly string[];
  allowNetwork: boolean;
  workspaceIsolation: "shared" | "isolated";
  isolateSideEffects: boolean;
  outputSchema?: Readonly<Record<string, unknown>>;
}

interface ChildState extends BackgroundSubagentRecord {
  owner: AgentToolScope;
  grant: ChildGrant;
  inbox: SubagentMailboxMessage[];
  outbox: SubagentMailboxMessage[];
  status: BackgroundSubagentRecord["status"];
  result?: SubagentDelegationResult;
  error?: string;
  finishedAtMs?: number;
  taint: TaintLevel;
  sourceEventIds: string[];
  completionNoticePending: boolean;
  plan?: AgentActivePlan;
}

type Activation = {
  record: ChildState;
  controller: AbortController;
  mailStart: number;
  initialPending: ReadonlySet<string>;
  resumedFromMail: boolean;
  completion?: Promise<unknown>;
};

export type SubagentParent = {
  scope: AgentToolScope;
  taint: TaintLevel;
  eventId?: string;
  channelId?: string;
  usageLedger?: AgentUsageLedger;
  lifetime?: AbortSignal;
  notifyViaAmbient?: boolean;
  isolateSideEffects?: boolean;
};

export interface SubagentSelection {
  modelPackageId?: string;
  modelPackageIds?: readonly string[];
  adapter?: AgentModelAdapter;
  modelFn?: AgentModelAdapter["model"];
  developerInstructions?: string;
  allowedTools?: readonly string[];
  toolRoutingMode: ToolRoutingMode;
  highRiskOwnerApproved: boolean;
  allowsTool?: AgentBindings["allowsTool"];
}

export interface ContinuableSubagentOptions {
  clock: { nowMs(): number };
  host: ExtensionHostView;
  graph: SessionGraphEngine;
  policyGate: CapabilityPolicyGate;
  idempotencyLedger: AgentCore["idempotencyLedger"];
  artifactStore: AgentCore["artifactStore"];
  contextRole?: AgentBindings["contextRole"];
  startJob?: AgentBindings["startJob"];
  manualPackageIds?(scope: AgentToolScope, allowsSkill: (packageId: string) => boolean): readonly string[] | undefined;
  systemInvariant: string;
  maxSteps: number;
  getSelection(): SubagentSelection;
  resolveReplay(scope: AgentToolScope): readonly AgentReplayTurn[];
  sourceMaySend(eventId: string): boolean;
  scopeIsCurrent(scope: AgentToolScope): boolean;
}

function intersect(left?: readonly string[], right?: readonly string[]): readonly string[] | undefined {
  return left && right ? left.filter(value => right.includes(value)) : left ?? right;
}

function higherTaint(left: TaintLevel, right: TaintLevel): TaintLevel {
  return TaintLevelSchema.options.indexOf(left) > TaintLevelSchema.options.indexOf(right) ? left : right;
}

const supportedSchemaKeys = new Set(["type", "properties", "required", "additionalProperties", "items", "enum", "const",
  "minimum", "maximum", "minLength", "maxLength", "description", "title"]);
const schemaTypes = new Set(["object", "array", "string", "boolean", "integer", "number", "null"]);

function assertSupportedOutputSchema(schema: Readonly<Record<string, unknown>>): void {
  if (JSON.stringify(schema).length > 16_384) throw new Error("SUBAGENT_OUTPUT_SCHEMA_TOO_LARGE");
  const invalid = () => { throw new Error("SUBAGENT_OUTPUT_SCHEMA_UNSUPPORTED"); };
  const validate = (item: unknown, depth: number): void => {
    if (!item || typeof item !== "object" || Array.isArray(item) || depth > 16) return invalid();
    const node = item as Record<string, unknown>;
    if (Object.keys(node).some(key => !supportedSchemaKeys.has(key))) return invalid();
    if (node.type !== undefined) {
      const types = Array.isArray(node.type) ? node.type : [node.type];
      if (!types.length || types.some(type => !schemaTypes.has(type))) return invalid();
    }
    if (node.required !== undefined && (!Array.isArray(node.required) || node.required.some(key => typeof key !== "string"))) return invalid();
    if (node.additionalProperties !== undefined && typeof node.additionalProperties !== "boolean") return invalid();
    if (node.properties !== undefined) {
      if (!node.properties || typeof node.properties !== "object" || Array.isArray(node.properties)) return invalid();
      for (const value of Object.values(node.properties)) validate(value, depth + 1);
    } else if (node.additionalProperties === false) return invalid();
    if (node.items !== undefined) validate(node.items, depth + 1);
    const scalar = (value: unknown) => value === null || ["string", "number", "boolean"].includes(typeof value);
    if (Object.hasOwn(node, "const") && !scalar(node.const)) return invalid();
    if (node.enum !== undefined && (!Array.isArray(node.enum) || !node.enum.length || node.enum.some(value => !scalar(value)))) return invalid();
    for (const key of ["minimum", "maximum", "minLength", "maxLength"]) {
      if (node[key] !== undefined && (typeof node[key] !== "number" || !Number.isFinite(node[key]))) return invalid();
    }
  };
  validate(schema, 1);
}

function outputProfile(id: string, native: boolean, requested?: Readonly<Record<string, unknown>>, declared?: Readonly<Record<string, unknown>>): AgentOutputProfile | undefined {
  if (!requested && !declared) return undefined;
  if (requested) assertSupportedOutputSchema(requested);
  if (declared) assertSupportedOutputSchema(declared);
  return {
    id, version: "1", ...(native ? { schema: requested ?? declared } : {}),
    parse(text) {
      const value = JSON.parse(text);
      if ((requested && !validateJsonSchemaStructural(requested, value)) || (declared && !validateJsonSchemaStructural(declared, value))) {
        throw new Error("SUBAGENT_OUTPUT_SCHEMA_MISMATCH");
      }
      return value;
    }
  };
}

export class ContinuableSubagents {
  private readonly active = new Map<string, Activation>();

  constructor(private readonly options: ContinuableSubagentOptions) {}

  private read(id: string): ChildState | undefined {
    const session = this.options.graph.getSession(id);
    const record = session?.metadata?.[metadataKey] as ChildState | undefined;
    if (!record || record.subagentId !== id || record.owner.sessionId !== session?.parentSessionId ||
      !this.options.scopeIsCurrent(record.owner) ||
      !record.sourceEventIds.every(this.options.sourceMaySend)) return undefined;
    const active = this.active.get(id);
    if (active) return active.record;
    if (record.status === "running") {
      record.status = "cancelled";
      record.error = "SUBAGENT_ACTIVATION_INTERRUPTED";
      record.finishedAtMs = this.options.clock.nowMs();
    }
    return record;
  }

  private write(record: ChildState) {
    if (this.options.scopeIsCurrent(record.owner) && record.sourceEventIds.every(this.options.sourceMaySend) &&
      this.options.graph.getSession(record.subagentId)?.parentSessionId === record.owner.sessionId) {
      this.options.graph.setSessionMetadata(record.subagentId, { [metadataKey]: record });
    }
  }

  private visible(record: ChildState): BackgroundSubagentRecord {
    const { owner: _owner, grant: _grant, taint: _taint, sourceEventIds: _events, completionNoticePending: _pending, plan: _plan, ...state } = record;
    return structuredClone(state);
  }

  private owned(scope: AgentToolScope, id: string): ChildState | undefined {
    const record = this.read(id);
    return record && sameAgentToolScope(record.owner, scope) ? record : undefined;
  }

  private children(scope: AgentToolScope): ChildState[] {
    return this.options.graph.listSessions().filter(session => session.parentSessionId === scope.sessionId)
      .flatMap(session => { const record = this.owned(scope, session.sessionId); return record ? [record] : []; });
  }

  private profile(id: string | undefined, audience: AgentToolScope["audience"]): AgentSubagentProfile | undefined {
    if (!id) return undefined;
    const { host } = this.options;
    const entries = host.listFacets(agentSubagentProfileFacet).filter(entry =>
      entry.implementation.id === id && host.allowsAudienceScope(entry.packageId, audience, entry.facetId));
    const selected = entries.length === 1 && host.invokeFacet(entries[0]!, profile => profile);
    if (!selected) throw new Error("SUBAGENT_PROFILE_UNAVAILABLE: " + id);
    return selected;
  }

  private create(params: SubagentDelegationParams, parent: SubagentParent, selection: SubagentSelection): ChildState {
    const graph = this.options.graph;
    if (!this.options.scopeIsCurrent(parent.scope) || (parent.eventId && !this.options.sourceMaySend(parent.eventId))) {
      throw new Error("SUBAGENT_SCOPE_MISMATCH");
    }
    const upper = this.read(parent.scope.sessionId)?.grant;
    const profile = this.profile(params.profileId, parent.scope.audience);
    const depth = (upper?.depth ?? 0) + 1;
    const maxDepth = Math.min(upper?.maxDepth ?? (params.maxDepth ?? profile?.maxDepth ?? 2), params.maxDepth ?? 8, profile?.maxDepth ?? 8);
    if (!Number.isInteger(maxDepth) || maxDepth < depth || maxDepth > 8) throw new Error("SUBAGENT_DEPTH_LIMIT");
    const workspaceIsolation = upper?.workspaceIsolation === "isolated" ? "isolated" : (params.workspaceIsolation ?? "shared");
    if (workspaceIsolation === "isolated" && (parent.scope.principalTrust !== "owner_verified" || parent.scope.audience !== "only_owner")) {
      throw new Error("SUBAGENT_WORKSPACE_ISOLATION_DENIED");
    }
    const grant: ChildGrant = {
      depth, maxDepth, workspaceIsolation, profileId: params.profileId, outputSchema: params.outputSchema,
      isolateSideEffects: parent.isolateSideEffects === true || upper?.isolateSideEffects === true,
      maxSteps: Math.min(this.options.maxSteps, params.maxSteps ?? profile?.maxSteps ?? 8, profile?.maxSteps ?? 16, upper?.maxSteps ?? 16),
      allowNetwork: (upper?.allowNetwork ?? true) && profile?.allowNetwork !== false &&
        (params.allowNetwork ?? profile?.allowNetwork) === true,
      allowedPackages: intersect(upper?.allowedPackages, params.allowedPackages),
      deniedPackages: [...(upper?.deniedPackages ?? []), ...(params.deniedPackages ?? [])],
      allowedTools: intersect(intersect(intersect(upper?.allowedTools, selection.allowedTools), profile?.allowedTools), params.allowedTools)
    };
    const parentBranch = graph.ensureSession(parent.scope.sessionId, { channelId: parent.channelId, audienceScope: parent.scope.audience });
    if (parentBranch.audienceScope !== parent.scope.audience) throw new Error("SUBAGENT_SCOPE_MISMATCH");
    const subagentId = "sub_" + randomUUID();
    const record: ChildState = {
      subagentId, parentSessionId: parent.scope.sessionId, owner: { ...parent.scope }, task: params.task,
      status: "running", inbox: [], outbox: [], startedAtMs: this.options.clock.nowMs(),
      completionNoticePending: false, grant, taint: parent.taint, sourceEventIds: parent.eventId ? [parent.eventId] : []
    };
    graph.createSession({ sessionId: subagentId, parentSessionId: parentBranch.sessionId, channelId: parentBranch.channelId,
      audienceScope: parent.scope.audience, title: params.task.slice(0, 120), metadata: { [metadataKey]: record } });
    return record;
  }

  private select(params: SubagentDelegationParams, parent: SubagentParent, selection: SubagentSelection): ChildState {
    if (!params.resumeSubagentId) return this.create(params, parent, selection);
    const record = this.owned(parent.scope, params.resumeSubagentId);
    if (!record) throw new Error("SUBAGENT_NOT_FOUND");
    const caps = ["profileId", "allowedPackages", "deniedPackages", "allowedTools", "allowNetwork", "maxSteps",
      "maxDepth", "outputSchema", "workspaceIsolation"] as const;
    if (caps.some(key => params[key] !== undefined)) throw new Error("SUBAGENT_RESUME_POLICY_IMMUTABLE");
    if (record.status === "running" || this.active.has(record.subagentId)) throw new Error("SUBAGENT_ALREADY_RUNNING");
    return record;
  }

  private currentMail(activation: Activation) {
    return activation.record.inbox.filter((message, index) => index >= activation.mailStart || activation.initialPending.has(message.messageId));
  }

  private admitMail(activation: Activation): StepInputs {
    const pending = this.currentMail(activation).filter(message => message.enteredRequestAtMs === undefined);
    return {
      inputs: pending.map(message => ({ id: message.messageId, role: "user", source: "agent.subagent_mailbox", content: message.content, taint: message.taint })),
      persistentIds: pending.map(message => message.messageId),
      onIncluded: ids => {
        let changed = false;
        for (const message of pending) if (ids.includes(message.messageId) && message.enteredRequestAtMs === undefined) {
          message.enteredRequestAtMs = this.options.clock.nowMs();
          changed = true;
        }
        if (changed) this.write(activation.record);
      }
    };
  }

  private begin(record: ChildState, task: string, parent: SubagentParent, selection: SubagentSelection, signal?: AbortSignal,
    includeMailboxMessage = false): Promise<SubagentDelegationResult> {
    parent.lifetime?.throwIfAborted();
    signal?.throwIfAborted();
    if (includeMailboxMessage) this.ensureMailboxRoom(record);
    record.status = "running";
    record.error = undefined;
    record.finishedAtMs = undefined;
    record.completionNoticePending = false;
    record.taint = higherTaint(record.taint, parent.taint);
    if (parent.eventId && !record.sourceEventIds.includes(parent.eventId)) record.sourceEventIds.push(parent.eventId);
    if (includeMailboxMessage) {
      record.inbox.push({ messageId: "msg_" + randomUUID(), from: "parent", content: task,
        createdAtMs: this.options.clock.nowMs(), taint: parent.taint });
    }
    const controller = new AbortController();
    const activation: Activation = { record, controller, mailStart: record.inbox.length, resumedFromMail: includeMailboxMessage,
      initialPending: new Set(record.inbox.filter(message => message.enteredRequestAtMs === undefined).map(message => message.messageId)) };
    this.active.set(record.subagentId, activation);
    this.write(record);
    const signals = [controller.signal, parent.lifetime, signal].filter((item): item is AbortSignal => Boolean(item));
    const operation = this.execute(activation, task, parent, selection, AbortSignal.any(signals)).then(result => {
      record.status = "completed";
      record.result = result;
      record.outbox.push({ messageId: "msg_" + randomUUID(), from: "subagent", content: result.summary, createdAtMs: this.options.clock.nowMs() });
      record.completionNoticePending = parent.notifyViaAmbient !== false;
      return result;
    }).catch(error => {
      record.status = signals.some(item => item.aborted) ? "cancelled" : "failed";
      record.error = error instanceof Error ? error.message : String(error);
      throw error;
    }).finally(() => {
      record.finishedAtMs = this.options.clock.nowMs();
      let excess = record.inbox.length - mailboxLimit;
      if (excess > 0) record.inbox = record.inbox.filter(message => {
        if (excess <= 0 || message.enteredRequestAtMs === undefined) return true;
        excess--;
        return false;
      });
      record.outbox = record.outbox.slice(-mailboxLimit);
      this.active.delete(record.subagentId);
      try { this.write(record); }
      finally { this.settling.delete(operation); }
    });
    activation.completion = operation;
    this.settling.add(operation);
    return operation;
  }

  spawn(params: SubagentDelegationParams, parent: SubagentParent): BackgroundSubagentRecord {
    const selection = this.options.getSelection();
    const record = this.select(params, parent, selection);
    void this.begin(record, params.task, parent, selection, undefined, Boolean(params.resumeSubagentId)).catch(() => undefined);
    return this.visible(record);
  }

  delegate(params: SubagentDelegationParams, signal: AbortSignal, parent: SubagentParent): Promise<SubagentDelegationResult> {
    const selection = this.options.getSelection();
    return this.begin(this.select(params, parent, selection), params.task, { ...parent, notifyViaAmbient: false },
      selection, signal, Boolean(params.resumeSubagentId));
  }

  get(scope: AgentToolScope, id: string): BackgroundSubagentRecord | undefined {
    const record = this.owned(scope, id);
    return record && this.visible(record);
  }

  list(scope: AgentToolScope): readonly BackgroundSubagentRecord[] {
    return this.children(scope).map(record => this.visible(record));
  }

  private ensureMailboxRoom(record: ChildState): void {
    if (record.inbox.filter(message => message.enteredRequestAtMs === undefined).length >= mailboxLimit) {
      throw new Error("SUBAGENT_MAILBOX_FULL");
    }
  }

  send(parent: SubagentParent, id: string, content: string): BackgroundSubagentRecord {
    const record = this.owned(parent.scope, id);
    if (!record) throw new Error("SUBAGENT_NOT_FOUND");
    if (!content.trim() || content.length > 4096) throw new Error("INVALID_SUBAGENT_MESSAGE");
    const active = this.active.get(id);
    if (!active) {
      void this.begin(record, content, parent, this.options.getSelection(), undefined, true).catch(() => undefined);
    } else {
      if (active.controller.signal.aborted || record.status !== "running") throw new Error("SUBAGENT_ACTIVATION_ENDING");
      this.ensureMailboxRoom(record);
      record.taint = higherTaint(record.taint, parent.taint);
      if (parent.eventId && !record.sourceEventIds.includes(parent.eventId)) record.sourceEventIds.push(parent.eventId);
      record.inbox.push({ messageId: "msg_" + randomUUID(), from: "parent", content, createdAtMs: this.options.clock.nowMs(), taint: parent.taint });
      this.write(record);
    }
    return this.visible(record);
  }

  updatePlan(scope: AgentToolScope, goal: string | undefined, steps: readonly AgentPlanStep[]): AgentActivePlan | undefined {
    const record = this.active.get(scope.sessionId)?.record;
    if (!record || !sameAgentToolScope({ ...record.owner, sessionId: record.subagentId }, scope)) return undefined;
    record.plan = {
      planId: record.plan?.planId ?? "plan_" + randomUUID(),
      goal: goal ?? record.plan?.goal ?? steps[0]?.title ?? "Active plan",
      steps: structuredClone(steps), updatedAtMs: this.options.clock.nowMs()
    };
    this.write(record);
    return structuredClone(record.plan);
  }

  cancel(scope: AgentToolScope, id: string): BackgroundSubagentRecord {
    const record = this.owned(scope, id);
    if (!record) throw new Error("SUBAGENT_NOT_FOUND");
    if (record.status === "running") {
      record.status = "cancelled";
      record.finishedAtMs = this.options.clock.nowMs();
      this.active.get(id)?.controller.abort(new Error("Background subagent cancelled"));
      this.write(record);
    }
    return this.visible(record);
  }

  notices(scope: AgentToolScope): StepInputs {
    const ready = this.children(scope).filter(record => record.completionNoticePending && record.result);
    return {
      inputs: ready.map(item => ({ id: item.subagentId, source: "agent.subagent_mailbox", version: "1", role: "untrusted_observation",
        content: "[Subagent " + item.subagentId + " completed] " + item.result!.summary.slice(0, 240) })),
      onIncluded: ids => {
        for (const record of ready) if (ids.includes(record.subagentId)) {
          const current = this.read(record.subagentId);
          if (!current || current.outbox.at(-1)?.messageId !== record.outbox.at(-1)?.messageId || !current.completionNoticePending) continue;
          current.completionNoticePending = false;
          this.write(current);
        }
      }
    };
  }

  stop(): void {
    for (const { controller } of this.active.values()) controller.abort(new Error("Runtime stopped"));
  }

  async closeScope(scope: AgentToolScope): Promise<void> {
    const children = [...this.active.values()].filter(child => sameAgentToolScope(child.record.owner, scope));
    await Promise.allSettled(children.flatMap(child => {
      child.controller.abort(new Error("Parent session closed"));
      const descendants = this.closeScope({ ...scope, sessionId: child.record.subagentId });
      return child.completion ? [child.completion, descendants] : [descendants];
    }));
  }

  async drain(): Promise<void> {
    await Promise.allSettled([...this.settling]);
  }

  hasPending(): boolean { return this.settling.size > 0; }

  private readonly settling = new Set<Promise<unknown>>();

  private async execute(activation: Activation, task: string, parent: SubagentParent, selection: SubagentSelection, signal: AbortSignal): Promise<SubagentDelegationResult> {
    const record = activation.record;
    const { grant } = record;
    const scope = { ...record.owner, sessionId: record.subagentId };
    const { audience, principalTrust } = scope;
    const selectedProfile = this.profile(grant.profileId, audience);
    const modelPackage = selectedProfile?.modelPackageId ?? selection.modelPackageId;
    const modelPackages = selectedProfile?.modelPackageId ? undefined : selection.modelPackageIds;
    const selected = selectedProfile?.modelPackageId || (!selection.adapter && !selection.modelFn && (modelPackage || modelPackages?.length))
      ? selectAgentModel({ host: this.options.host, modelPackageId: modelPackage, modelPackageIds: modelPackages, audience }, undefined)
      : undefined;
    const modelLease = selected?.lease?.();
    const host = this.options.host.createScopedView({ scopeId: scope.sessionId, allowedPackages: grant.allowedPackages,
      deniedPackages: grant.deniedPackages, allowedFacets: ["agent.tool_provider", "agent.context_contributor", "agent.skill_manual", "agent.execution_guard"],
      audienceCeiling: audience, allowNetwork: grant.allowNetwork && selectedProfile?.allowNetwork !== false });
    const allowsContext = (packageId: string) => grant.workspaceIsolation !== "isolated" ||
      !host.listFacets(agentSkillManualFacet).some(entry => entry.packageId === packageId &&
        (entry.implementation.originTrust === "untrusted_workspace" || entry.implementation.originTrust === "trusted_workspace"));
    const allowsSkill = (packageId: string) => allowsContext(packageId) &&
      host.listFacets(agentSkillManualFacet).some(entry => entry.packageId === packageId);
    const activeManuals = () => this.options.manualPackageIds?.(scope, allowsSkill);
    const workspaceEntry = grant.workspaceIsolation === "isolated" ? host.listFacets(agentToolProviderFacet)
      .find(entry => entry.packageId === "builtin.workspace-tools" && entry.implementation.isolateWorkspace &&
        host.allowsAudienceScope(entry.packageId, audience, entry.facetId)) : undefined;
    const workspaceLease = workspaceEntry && host.leaseFacet(workspaceEntry);
    const authorized = () => {
      if (!this.options.scopeIsCurrent(scope) || !record.sourceEventIds.every(this.options.sourceMaySend) || selected?.live() === false) return false;
      try { return this.profile(grant.profileId, audience) === selectedProfile; }
      catch { return false; }
    };
    const turnSignal = AbortSignal.any([signal, ...[modelLease?.signal, workspaceLease?.signal].filter((value): value is AbortSignal => Boolean(value))]);
    let isolation;
    try {
      if (!authorized()) throw new Error("SUBAGENT_SOURCE_REVOKED");
      if (grant.workspaceIsolation === "isolated") {
        if (!workspaceEntry) throw new Error("SUBAGENT_WORKSPACE_ISOLATION_UNAVAILABLE");
        isolation = await host.invokeFacetAsync(workspaceEntry, provider =>
          provider.isolateWorkspace!({ parentScope: record.owner, childScope: scope, signal: turnSignal }));
        if (!isolation) throw new Error("SUBAGENT_WORKSPACE_ISOLATION_UNAVAILABLE");
      }
      const adapter = selected?.adapter ?? selection.adapter;
      const profile = outputProfile("subagent." + (grant.profileId ?? "output"), adapter?.capabilities?.structuredOutput === true,
        grant.outputSchema, selectedProfile?.outputSchema);
      const history = this.options.resolveReplay(scope);
      const runId = "subturn_" + randomUUID();
      const result = await runAgentTurn({
        runId,
        inputs: [
          { id: "subagent_safety_invariant", source: "host.safety", version: "1", role: "system_invariant", content: this.options.systemInvariant },
          ...(selection.developerInstructions ? [{ id: "subagent_developer_frame", source: "host.developer", version: "1", role: "developer_frame" as const, content: selection.developerInstructions }] : []),
          ...(selectedProfile ? [{ id: "subagent_profile", source: "agent.subagent_profile", version: "1", role: "developer_frame" as const, content: selectedProfile.developerInstructions }] : []),
          ...(profile ? [{ id: "subagent_output", source: "agent.subagent_profile", version: "1", role: "developer_frame" as const, content: "Return a JSON value that satisfies the subagent's output schema." }] : []),
          ...(profile ? [{ id: "subagent_output_schema", source: "agent.delegate_subagent", version: "1", role: "user" as const,
            content: "Output schema: " + JSON.stringify(grant.outputSchema ?? selectedProfile?.outputSchema) }] : []),
          ...(activation.resumedFromMail ? [] : [{ id: "subagent_task", source: "agent.delegate_subagent", version: "1", role: "user" as const, content: task }])
        ],
        signal: turnSignal, takeStepInputs: () => this.admitMail(activation),
        history, historyCanSend: authorized, profile,
        maxSteps: Math.min(grant.maxSteps, selectedProfile?.maxSteps ?? 16),
        usageLedger: parent.usageLedger?.fork(),
        adapter,
        model: selected || selection.adapter ? undefined : selection.modelFn,
        bindings: {
          host, audience, initialTaint: record.taint, toolScope: scope, sourceEventId: parent.eventId ?? record.sourceEventIds.at(-1),
          allowsContext,
          get manualPackageIds() { return activeManuals(); },
          artifactStore: this.options.artifactStore, contextRole: this.options.contextRole,
          startJob: grant.workspaceIsolation === "isolated" ? undefined : this.options.startJob,
          allowsTool: (packageId, name, meta) => {
            if (!authorized() || (selection.allowsTool && !selection.allowsTool(packageId, name, meta))) return false;
            if (selection.allowedTools && !selection.allowedTools.includes(name)) return false;
            if (grant.allowedTools && !grant.allowedTools.includes(name)) return false;
            if (selectedProfile?.allowedTools && !selectedProfile.allowedTools.includes(name)) return false;
            if (packageId === INTRINSIC_TOOLS_PACKAGE_ID && !safeIntrinsic.has(name) &&
              !(grant.depth < Math.min(grant.maxDepth, selectedProfile?.maxDepth ?? 8) && delegationIntrinsic.has(name))) return false;
            if (grant.workspaceIsolation === "isolated" && workspaceProcess.test(name)) return false;
            const risk = meta.capabilityRisk ?? "high_side_effect_privileged";
            if ((grant.isolateSideEffects || parent.isolateSideEffects) && risk !== "read_only_safe" &&
              !(packageId === INTRINSIC_TOOLS_PACKAGE_ID && (delegationIntrinsic.has(name) || name === "agent.update_plan")) &&
              !(packageId === "builtin.workspace-tools" && grant.workspaceIsolation === "isolated" && risk === "low_read_and_scoped_write")) return false;
            if (selection.toolRoutingMode === "dual_speed_w1_w2" && risk !== "read_only_safe") return false;
            const decision = this.options.policyGate.evaluate(principalTrust, audience, risk, higherTaint(record.taint, meta.activeTurnTaint), name);
            return decision === "ALLOW" || decision === "ALLOW_REDACTED" ||
              (decision === "REQUIRE_OWNER_CONFIRM" && selection.highRiskOwnerApproved);
          }
        }
      });
      turnSignal.throwIfAborted();
      if (isolation) {
        await Promise.allSettled([...this.active.values()]
          .filter(child => sameAgentToolScope(child.record.owner, scope))
          .flatMap(child => child.completion ? [child.completion] : []));
        turnSignal.throwIfAborted();
      }
      if (profile && result.stopReason === "finished" && result.output === undefined) throw new Error("SUBAGENT_OUTPUT_SCHEMA_MISMATCH");
      if (!authorized()) throw new Error("SUBAGENT_SOURCE_REVOKED");
      const preview = result.stopReason === "finished" ? await isolation?.preview() : undefined;
      const summary = typeof result.output === "string" ? result.output :
        result.output !== undefined ? JSON.stringify(result.output) : result.rounds.at(-1)?.text ?? "";
      const rounds = result.replayRounds ?? result.rounds;
      const taint = record.taint = higherTaint(record.taint, result.replayTaint ?? record.taint);
      const admittedMail = this.currentMail(activation).filter(message => message.enteredRequestAtMs !== undefined).map(message => message.content);
      const user = [...(activation.resumedFromMail ? [] : [task]), ...admittedMail].join("\n\n") || undefined;
      this.options.graph.appendTurnCheckpoint({
        sessionId: scope.sessionId, stateRev: 0, userText: user, assistantText: summary, rounds: result.rounds, taintWatermark: taint,
        contextProvenance: { memoryIds: [], sourceEventIds: record.sourceEventIds, dynamicContractIds: [] },
        replay: { version: 1, sourceEventId: runId, scope, turn: { sourceEventId: runId, user, rounds: [...rounds], taint } }
      });
      return {
        subagentId: scope.sessionId, summary, stopReason: result.stopReason, rounds: result.rounds.length,
        toolCallsExecuted: result.rounds.reduce((sum, round) => sum + round.receipts.length, 0), goalVerification: result.goalVerification, taint,
        ...(profile && result.output !== undefined ? { structuredOutput: result.output } : {}),
        ...(result.usage ? { usage: result.usage } : {}), ...(preview ? { changeSetId: preview.changeSetId } : {})
      };
    } finally {
      try { await isolation?.dispose(); }
      finally { workspaceLease?.dispose(); modelLease?.dispose(); }
    }
  }
}
