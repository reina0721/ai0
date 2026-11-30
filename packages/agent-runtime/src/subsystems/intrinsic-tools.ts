import { agentToolProviderFacet } from "@kernelbrand/agent-core";
import { askUserTool } from "./user-question-tool.js";
import type { AgencyTaskRecord } from "@kernelbrand/cognition-core";
import type {
  ActiveKitSnapshot,
  DynamicContractCoordinates,
  DynamicContractKind,
  DynamicContractQueryOptions,
  DynamicContractSnapshot,
  DynamicContractValidationOptions,
  ExtensionHostView,
  ExtensionPackageState,
  FacetPoint,
  FacetRegistration,
  ScopedExtensionPolicy,
  ServiceContract
} from "@kernelbrand/extension-core";
import type {
  AgentToolDefinition,
  AgentToolExecutionContext,
  AgentToolProvider,
  AgentToolScope,
  AgentValueSchema,
  AudienceScope,
  BackgroundSubagentRecord,
  CapabilityRisk,
  CognitionMemoryQuery,
  CognitionMemoryRecord,
  CognitionMemoryTier,
  StateDomain,
  SubagentDelegationResult,
  SubagentDelegationParams
} from "@kernelbrand/protocol";

export type { BackgroundSubagentRecord, SubagentDelegationParams, SubagentDelegationResult, SubagentMailboxMessage } from "@kernelbrand/protocol";

export const INTRINSIC_TOOLS_PACKAGE_ID = "runtime.intrinsic";

export type AgentPlanStepStatus = "pending" | "in_progress" | "completed" | "blocked";

export interface AgentPlanStep {
  readonly stepId: string;
  readonly title: string;
  readonly status: AgentPlanStepStatus;
}

export interface AgentActivePlan {
  readonly planId: string;
  readonly goal: string;
  readonly steps: readonly AgentPlanStep[];
  readonly basedOnMemoryIds?: readonly string[];
  readonly updatedAtMs: number;
}

export interface SkillDirectoryEntry {
  readonly packageId: string;
  readonly skillId: string;
  readonly displayName?: string;
  readonly description?: string;
  readonly summary: string;
  readonly allowedTools?: readonly string[];
  readonly active: boolean;
  readonly slug?: string;
  readonly whenToUse?: string;
  readonly originTrust?: "trusted_host" | "trusted_workspace" | "untrusted_workspace";
}

export interface ActivatedSkillManual {
  readonly packageId: string;
  readonly skillId: string;
  readonly instructions: string;
  readonly allowedTools?: readonly string[];
  readonly originTrust?: SkillDirectoryEntry["originTrust"];
  readonly resources?: readonly string[];
}

export interface IntrinsicToolRuntimePort {
  updatePlan(
    goal: string | undefined,
    steps: readonly AgentPlanStep[],
    basedOnMemoryIds?: readonly string[],
    context?: AgentToolExecutionContext
  ): AgentActivePlan;
  delegateSubagent(params: SubagentDelegationParams, signal: AbortSignal, context: AgentToolExecutionContext): Promise<SubagentDelegationResult>;
  spawnBackgroundSubagent?(params: SubagentDelegationParams, context: AgentToolExecutionContext): BackgroundSubagentRecord;
  listBackgroundSubagents?(scope: AgentToolScope): readonly BackgroundSubagentRecord[];
  sendSubagentMessage?(scope: AgentToolScope, subagentId: string, content: string, context: AgentToolExecutionContext): BackgroundSubagentRecord;
  cancelBackgroundSubagent?(scope: AgentToolScope, subagentId: string): BackgroundSubagentRecord;
  listSkills(query?: string, context?: AgentToolExecutionContext): readonly SkillDirectoryEntry[];
  activateSkill(packageOrSkillId: string, context?: AgentToolExecutionContext): ActivatedSkillManual;
  readSkillResource?(scope: AgentToolScope, packageId: string, path: string, context?: AgentToolExecutionContext): string;
  dispatchBackgroundGoal(params: {
    goal: string;
    capabilityRisk?: CapabilityRisk;
    steps?: Array<{ step_title: string; actuator_or_tool_id?: string }>;
    basedOnMemoryIds?: readonly string[];
  }): AgencyTaskRecord;
  recallMemories(
    query: Omit<CognitionMemoryQuery, "audienceScope">,
    signal: AbortSignal
  ): Promise<readonly CognitionMemoryRecord[]>;
  proposeMemory(
    params: {
      content: string;
      memoryTier: CognitionMemoryTier;
      interactionFrame?: string;
      basedOnMemoryIds?: readonly string[];
      premiseQuantifier?: "all_of" | "any_of";
      minPremiseCount?: number;
      validFromMs?: number;
      validUntilMs?: number;
    },
    signal: AbortSignal
  ): Promise<{ accepted: boolean; reason?: string; record?: CognitionMemoryRecord }>;
  reviseMemory?(
    params: {
      targetMemoryId: string;
      relation: "supersedes" | "contradicts";
      replacementContent?: string;
      memoryTier?: CognitionMemoryTier;
      reason?: string;
    },
    signal: AbortSignal
  ): Promise<{
    accepted: boolean;
    reason?: string;
    invalidatedMemoryIds: readonly string[];
    pausedTaskIds: readonly string[];
    replacementRecord?: CognitionMemoryRecord;
  }>;
}

const VALID_PLAN_STATUSES = new Set<AgentPlanStepStatus>(["pending", "in_progress", "completed", "blocked"]);
const VALID_MEMORY_TIERS = new Set<CognitionMemoryTier>([
  "episodic_trace",
  "perceptual_hypothesis",
  "non_literal_frame",
  "semantic_fact"
]);
const VALID_CAPABILITY_RISKS = new Set<CapabilityRisk>([
  "read_only_safe",
  "low_read_and_scoped_write",
  "high_side_effect_privileged"
]);
const VALID_REVISION_RELATIONS = new Set<"supersedes" | "contradicts">(["supersedes", "contradicts"]);

function expectRecord(input: unknown, label: string): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError(`Expected object for ${label}`);
  }
  return input as Record<string, unknown>;
}

function parseOptionalStringArray(raw: unknown, fieldName: string): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== "string" || !item.trim())) {
    throw new TypeError(`${fieldName} must be an array of non-empty strings`);
  }
  return raw.map((item) => (item as string).trim());
}

const subagentInputSchema = {
  jsonSchema: {
    type: "object", required: ["task"], additionalProperties: false,
    properties: {
      task: { type: "string", minLength: 1, maxLength: 4096 },
      allowedPackages: { type: "array", items: { type: "string" } },
      deniedPackages: { type: "array", items: { type: "string" } },
      allowedTools: { type: "array", items: { type: "string" } },
      allowNetwork: { type: "boolean" },
      maxSteps: { type: "integer", minimum: 1, maximum: 16 },
      profileId: { type: "string" },
      resumeSubagentId: { type: "string" },
      outputSchema: { type: "object" },
      maxDepth: { type: "integer", minimum: 1, maximum: 8 },
      workspaceIsolation: { type: "string", enum: ["shared", "isolated"] }
    }
  },
  parse(raw: unknown): SubagentDelegationParams {
    const obj = expectRecord(raw, "subagent delegation");
    const { task, allowNetwork, workspaceIsolation, outputSchema, profileId, resumeSubagentId } = obj;
    if (typeof task !== "string" || !task.trim() || task.length > 4096) throw new TypeError("Invalid subagent task");
    if (allowNetwork !== undefined && typeof allowNetwork !== "boolean") throw new TypeError("Invalid subagent network policy");
    if (workspaceIsolation !== undefined && workspaceIsolation !== "shared" && workspaceIsolation !== "isolated") throw new TypeError("Invalid workspace isolation");
    const limit = (key: "maxDepth" | "maxSteps", max: number) => {
      const value = obj[key];
      if (value === undefined) return undefined;
      if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) throw new TypeError("Invalid " + key);
      return value;
    };
    const id = (value: unknown) => {
      if (value === undefined) return undefined;
      if (typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(value)) throw new TypeError("Invalid subagent/profile ID");
      return value;
    };
    return {
      task: task.trim(), allowNetwork, workspaceIsolation,
      profileId: id(profileId), resumeSubagentId: id(resumeSubagentId),
      outputSchema: outputSchema === undefined ? undefined : expectRecord(outputSchema, "subagent output schema"),
      maxSteps: limit("maxSteps", 16), maxDepth: limit("maxDepth", 8),
      allowedPackages: parseOptionalStringArray(obj.allowedPackages, "allowedPackages"),
      deniedPackages: parseOptionalStringArray(obj.deniedPackages, "deniedPackages"),
      allowedTools: parseOptionalStringArray(obj.allowedTools, "allowedTools")
    };
  }
};

const passthroughResultSchema: AgentValueSchema = {
  jsonSchema: { type: "object" },
  parse: (value) => expectRecord(value, "tool result")
};

export function createIntrinsicAgentTools(
  port: IntrinsicToolRuntimePort,
  options: { subagentCapabilityRisk?: CapabilityRisk } = {}
): AgentToolDefinition[] {
  return [
    askUserTool,
    {
      name: "agent.update_plan",
      description: "Create or update the agent's structured multi-step execution plan in cognitive domain D4.",
      capabilityRisk: "read_only_safe",
      inputSchema: {
        jsonSchema: {
          type: "object",
          required: ["steps"],
          properties: {
            goal: { type: "string" },
            basedOnMemoryIds: { type: "array", items: { type: "string" } },
            steps: {
              type: "array",
              items: {
                type: "object",
                required: ["stepId", "title", "status"],
                properties: {
                  stepId: { type: "string" },
                  title: { type: "string" },
                  status: { type: "string", enum: ["pending", "in_progress", "completed", "blocked"] }
                }
              }
            }
          }
        },
        parse(raw) {
          const obj = expectRecord(raw, "agent.update_plan");
          if (obj.goal !== undefined && typeof obj.goal !== "string") {
            throw new TypeError("goal must be a string");
          }
          if (!Array.isArray(obj.steps) || obj.steps.length === 0) {
            throw new TypeError("steps must be a non-empty array");
          }
          const steps: AgentPlanStep[] = obj.steps.map((item, idx) => {
            const step = expectRecord(item, `steps[${idx}]`);
            const stepId = typeof step.stepId === "string" && step.stepId.trim() ? step.stepId.trim() : "";
            const title = typeof step.title === "string" && step.title.trim() ? step.title.trim() : "";
            const status = step.status as AgentPlanStepStatus;
            if (!stepId || !title || !VALID_PLAN_STATUSES.has(status)) {
              throw new TypeError(`Invalid plan step at index ${idx}`);
            }
            return { stepId, title, status };
          });
          const basedOnMemoryIds = parseOptionalStringArray(obj.basedOnMemoryIds, "basedOnMemoryIds");
          return {
            ...(typeof obj.goal === "string" ? { goal: obj.goal } : {}),
            ...(basedOnMemoryIds ? { basedOnMemoryIds } : {}),
            steps
          };
        }
      },
      resultSchema: passthroughResultSchema,
      execute(call, _signal, context) {
        try {
          const parsed = call.input as {
            goal?: string;
            steps: readonly AgentPlanStep[];
            basedOnMemoryIds?: readonly string[];
          };
          const plan = port.updatePlan(parsed.goal, parsed.steps, parsed.basedOnMemoryIds, context);
          return { status: "verified", value: plan };
        } catch (error) {
          return { status: "failed", error: error instanceof Error ? error.message : String(error) };
        }
      },
      project: (value) => value
    },
    {
      name: "agent.delegate_subagent",
      description:
        "Delegate a self-contained subtask to an isolated subagent turn running under a monotonically attenuated ScopedExtensionView.",
      capabilityRisk: options.subagentCapabilityRisk ?? "read_only_safe",
      inputSchema: subagentInputSchema,
      resultSchema: passthroughResultSchema,
      async execute(call, signal, context) {
        if (!context?.scope) return { status: "failed", error: "SUBAGENT_SCOPE_REQUIRED" };
        try {
          const parsed = call.input as SubagentDelegationParams;
          const outcome = await port.delegateSubagent(parsed, signal, context);
          return {
            status: outcome.stopReason === "finished" ? "verified" : "unverified",
            ...(outcome.taint ? { resultTaint: outcome.taint } : {}),
            value: outcome
          };
        } catch (error) {
          if (signal.aborted) throw error;
          return { status: "failed", error: error instanceof Error ? error.message : String(error) };
        }
      },
      project: (value) => value
    },
    {
      name: "agent.list_skills",
      description:
        "List available SKILL.md methodology manuals visible in the current scope without loading full bodies into context.",
      capabilityRisk: "read_only_safe",
      inputSchema: {
        jsonSchema: {
          type: "object",
          properties: {
            query: { type: "string" }
          },
          additionalProperties: false
        },
        parse(raw) {
          const obj = raw === undefined || raw === null ? {} : expectRecord(raw, "agent.list_skills");
          if (obj.query !== undefined && typeof obj.query !== "string") {
            throw new TypeError("query must be a string");
          }
          return { ...(typeof obj.query === "string" ? { query: obj.query } : {}) };
        }
      },
      resultSchema: passthroughResultSchema,
      execute(call, _signal, context) {
        try {
          const parsed = call.input as { query?: string };
          const skills = port.listSkills(parsed.query, context);
          return { status: "verified", value: { count: skills.length, skills },
            ...(skills.some(skill => skill.originTrust === "untrusted_workspace") ? { resultTaint: "untrusted_external" as const } : {}) };
        } catch (error) {
          return { status: "failed", error: error instanceof Error ? error.message : String(error) };
        }
      },
      project: (value) => value
    },
    {
      name: "agent.activate_skill",
      description:
        "Activate a SKILL.md manual by packageId or skillId so its full SOP instructions are loaded and bound for this session.",
      capabilityRisk: "read_only_safe",
      inputSchema: {
        jsonSchema: {
          type: "object",
          required: ["packageId"],
          properties: {
            packageId: { type: "string" }
          },
          additionalProperties: false
        },
        parse(raw) {
          const obj = expectRecord(raw, "agent.activate_skill");
          if (typeof obj.packageId !== "string" || !obj.packageId.trim()) {
            throw new TypeError("packageId must be a non-empty string");
          }
          return { packageId: obj.packageId.trim() };
        }
      },
      resultSchema: passthroughResultSchema,
      execute(call, _signal, context) {
        try {
          const parsed = call.input as { packageId: string };
          const manual = port.activateSkill(parsed.packageId, context);
          return {
            status: "verified",
            ...(manual.originTrust === "untrusted_workspace" ? { resultTaint: "untrusted_external" as const } : {}),
            value: {
              ...manual,
              active: true
            }
          };
        } catch (error) {
          return { status: "failed", error: error instanceof Error ? error.message : String(error) };
        }
      },
      project: (value) => value
    },
    {
      name: "agent.read_skill_resource",
      description: "Read an advertised UTF-8 resource by its path relative to an already active SKILL.md in this session.",
      capabilityRisk: "read_only_safe",
      resultTaint: "untrusted_external",
      inputSchema: {
        jsonSchema: {
          type: "object", required: ["packageId", "path"], additionalProperties: false,
          properties: { packageId: { type: "string" }, path: { type: "string" } }
        },
        parse(raw) {
          const obj = expectRecord(raw, "agent.read_skill_resource");
          if (typeof obj.packageId !== "string" || !obj.packageId || typeof obj.path !== "string" || !obj.path) {
            throw new TypeError("packageId and path are required");
          }
          return { packageId: obj.packageId, path: obj.path };
        }
      },
      resultSchema: passthroughResultSchema,
      execute(call, signal, context) {
        signal.throwIfAborted();
        const { packageId, path } = call.input as { packageId: string; path: string };
        try {
          if (!context?.scope || !port.readSkillResource) throw new Error("Unscoped");
          return { status: "verified", value: { packageId, path, text: port.readSkillResource(context.scope, packageId, path, context) } };
        } catch {
          return { status: "failed", error: "Skill resource unavailable in this scope" };
        }
      },
      project: (value) => value
    },
    {
      name: "agent.dispatch_background_goal",
      description: "Register an asynchronous background goal in cognitive domain D4 for W2 worker execution.",
      capabilityRisk: "read_only_safe",
      inputSchema: {
        jsonSchema: {
          type: "object",
          required: ["goal"],
          properties: {
            goal: { type: "string" },
            capabilityRisk: {
              type: "string",
              enum: ["read_only_safe", "low_read_and_scoped_write", "high_side_effect_privileged"]
            },
            steps: { type: "array", items: { type: "string" } },
            basedOnMemoryIds: { type: "array", items: { type: "string" } }
          }
        },
        parse(raw) {
          const obj = expectRecord(raw, "agent.dispatch_background_goal");
          if (typeof obj.goal !== "string" || !obj.goal.trim()) {
            throw new TypeError("goal must be a non-empty string");
          }
          const risk = obj.capabilityRisk as CapabilityRisk | undefined;
          if (risk !== undefined && !VALID_CAPABILITY_RISKS.has(risk)) {
            throw new TypeError("Invalid capabilityRisk");
          }
          const steps =
            Array.isArray(obj.steps) && obj.steps.every((s) => typeof s === "string" && s.trim())
              ? (obj.steps as string[]).map((step_title) => ({ step_title }))
              : undefined;
          const basedOnMemoryIds = parseOptionalStringArray(obj.basedOnMemoryIds, "basedOnMemoryIds");
          return {
            goal: obj.goal.trim(),
            ...(risk ? { capabilityRisk: risk } : {}),
            ...(steps ? { steps } : {}),
            ...(basedOnMemoryIds ? { basedOnMemoryIds } : {})
          };
        }
      },
      resultSchema: passthroughResultSchema,
      execute(call) {
        try {
          const parsed = call.input as {
            goal: string;
            capabilityRisk?: CapabilityRisk;
            steps?: Array<{ step_title: string }>;
            basedOnMemoryIds?: readonly string[];
          };
          const task = port.dispatchBackgroundGoal(parsed);
          return {
            status: "verified",
            value: {
              taskId: task.task_id,
              goal: task.goal,
              status: task.status,
              capabilityRisk: task.capability_risk,
              ...(task.based_on_memory_ids ? { basedOnMemoryIds: task.based_on_memory_ids } : {})
            }
          };
        } catch (error) {
          return { status: "failed", error: error instanceof Error ? error.message : String(error) };
        }
      },
      project: (value) => value
    },
    {
      name: "agent.recall_memory",
      description: "Retrieve audience-authorized cognitive memories matching a query.",
      capabilityRisk: "read_only_safe",
      inputSchema: {
        jsonSchema: {
          type: "object",
          required: ["query"],
          properties: {
            query: { type: "string" },
            limit: { type: "integer", minimum: 1, maximum: 20 }
          }
        },
        parse(raw) {
          const obj = expectRecord(raw, "agent.recall_memory");
          if (typeof obj.query !== "string") throw new TypeError("query must be a string");
          if (
            obj.limit !== undefined &&
            (typeof obj.limit !== "number" || !Number.isInteger(obj.limit) || obj.limit < 1 || obj.limit > 20)
          ) {
            throw new TypeError("limit must be an integer between 1 and 20");
          }
          return {
            query: obj.query,
            ...(typeof obj.limit === "number" ? { limit: obj.limit } : {})
          };
        }
      },
      resultSchema: passthroughResultSchema,
      async execute(call, signal) {
        try {
          const parsed = call.input as { query: string; limit?: number };
          const memories = await port.recallMemories(parsed, signal);
          return {
            status: "verified", value: { count: memories.length, memories },
            provenanceRefs: { memoryIds: memories.map(memory => memory.memoryId), eventIds: [] }
          };
        } catch (error) {
          if (signal.aborted) throw error;
          return { status: "failed", error: error instanceof Error ? error.message : String(error) };
        }
      },
      project: (value) => value
    },
    {
      name: "agent.propose_memory",
      description:
        "Propose a durable cognitive memory record through the EpistemicMemoryFirewall and active memory provider.",
      capabilityRisk: "low_read_and_scoped_write",
      inputSchema: {
        jsonSchema: {
          type: "object",
          required: ["content"],
          properties: {
            content: { type: "string" },
            memoryTier: {
              type: "string",
              enum: ["episodic_trace", "perceptual_hypothesis", "non_literal_frame", "semantic_fact"]
            },
            interactionFrame: { type: "string" },
            basedOnMemoryIds: { type: "array", items: { type: "string" } },
            premiseQuantifier: { type: "string", enum: ["all_of", "any_of"] },
            minPremiseCount: { type: "integer", minimum: 1 },
            validFromMs: { type: "number" },
            validUntilMs: { type: "number" }
          }
        },
        parse(raw) {
          const obj = expectRecord(raw, "agent.propose_memory");
          if (typeof obj.content !== "string" || !obj.content.trim()) {
            throw new TypeError("content must be a non-empty string");
          }
          const tier = (obj.memoryTier ?? "episodic_trace") as CognitionMemoryTier;
          if (!VALID_MEMORY_TIERS.has(tier)) {
            throw new TypeError("Invalid memoryTier");
          }
          if (obj.interactionFrame !== undefined && typeof obj.interactionFrame !== "string") {
            throw new TypeError("interactionFrame must be a string");
          }
          if (
            obj.premiseQuantifier !== undefined &&
            obj.premiseQuantifier !== "all_of" &&
            obj.premiseQuantifier !== "any_of"
          ) {
            throw new TypeError("premiseQuantifier must be 'all_of' or 'any_of'");
          }
          if (
            obj.minPremiseCount !== undefined &&
            (typeof obj.minPremiseCount !== "number" || !Number.isInteger(obj.minPremiseCount) || obj.minPremiseCount < 1)
          ) {
            throw new TypeError("minPremiseCount must be a positive integer");
          }
          if (obj.validFromMs !== undefined && (typeof obj.validFromMs !== "number" || !Number.isFinite(obj.validFromMs))) {
            throw new TypeError("validFromMs must be a finite number");
          }
          if (obj.validUntilMs !== undefined && (typeof obj.validUntilMs !== "number" || !Number.isFinite(obj.validUntilMs))) {
            throw new TypeError("validUntilMs must be a finite number");
          }
          const basedOnMemoryIds = parseOptionalStringArray(obj.basedOnMemoryIds, "basedOnMemoryIds");
          return {
            content: obj.content.trim(),
            memoryTier: tier,
            ...(typeof obj.interactionFrame === "string" ? { interactionFrame: obj.interactionFrame } : {}),
            ...(basedOnMemoryIds ? { basedOnMemoryIds } : {}),
            ...(obj.premiseQuantifier !== undefined
              ? { premiseQuantifier: obj.premiseQuantifier as "all_of" | "any_of" }
              : {}),
            ...(typeof obj.minPremiseCount === "number" ? { minPremiseCount: obj.minPremiseCount } : {}),
            ...(typeof obj.validFromMs === "number" ? { validFromMs: obj.validFromMs } : {}),
            ...(typeof obj.validUntilMs === "number" ? { validUntilMs: obj.validUntilMs } : {})
          };
        }
      },
      resultSchema: passthroughResultSchema,
      async execute(call, signal) {
        try {
          const parsed = call.input as {
            content: string;
            memoryTier: CognitionMemoryTier;
            interactionFrame?: string;
            basedOnMemoryIds?: readonly string[];
            premiseQuantifier?: "all_of" | "any_of";
            minPremiseCount?: number;
            validFromMs?: number;
            validUntilMs?: number;
          };
          const outcome = await port.proposeMemory(parsed, signal);
          if (!outcome.accepted) {
            return { status: "failed", error: outcome.reason ?? "MEMORY_PROPOSAL_REJECTED" };
          }
          return { status: "verified", value: outcome };
        } catch (error) {
          if (signal.aborted) throw error;
          return { status: "failed", error: error instanceof Error ? error.message : String(error) };
        }
      },
      project: (value) => value
    },
    {
      name: "agent.revise_memory",
      description:
        "Epistemic belief revision: refute or supersede an outdated/false memory record while preserving audit history, cascading stale-premise invalidation to derived memories, and pausing dependent active tasks.",
      capabilityRisk: "low_read_and_scoped_write",
      inputSchema: {
        jsonSchema: {
          type: "object",
          required: ["targetMemoryId", "relation"],
          properties: {
            targetMemoryId: { type: "string" },
            relation: { type: "string", enum: ["supersedes", "contradicts"] },
            replacementContent: { type: "string" },
            memoryTier: {
              type: "string",
              enum: ["episodic_trace", "perceptual_hypothesis", "non_literal_frame", "semantic_fact"]
            },
            reason: { type: "string" }
          }
        },
        parse(raw) {
          const obj = expectRecord(raw, "agent.revise_memory");
          if (typeof obj.targetMemoryId !== "string" || !obj.targetMemoryId.trim()) {
            throw new TypeError("targetMemoryId must be a non-empty string");
          }
          const relation = obj.relation as "supersedes" | "contradicts";
          if (!VALID_REVISION_RELATIONS.has(relation)) {
            throw new TypeError("relation must be 'supersedes' or 'contradicts'");
          }
          if (obj.replacementContent !== undefined && typeof obj.replacementContent !== "string") {
            throw new TypeError("replacementContent must be a string");
          }
          const tier =
            obj.memoryTier !== undefined ? (obj.memoryTier as CognitionMemoryTier) : undefined;
          if (tier !== undefined && !VALID_MEMORY_TIERS.has(tier)) {
            throw new TypeError("Invalid memoryTier");
          }
          if (obj.reason !== undefined && typeof obj.reason !== "string") {
            throw new TypeError("reason must be a string");
          }
          return {
            targetMemoryId: obj.targetMemoryId.trim(),
            relation,
            ...(typeof obj.replacementContent === "string" && obj.replacementContent.trim()
              ? { replacementContent: obj.replacementContent.trim() }
              : {}),
            ...(tier !== undefined ? { memoryTier: tier } : {}),
            ...(typeof obj.reason === "string" && obj.reason.trim() ? { reason: obj.reason.trim() } : {})
          };
        }
      },
      resultSchema: passthroughResultSchema,
      async execute(call, signal) {
        if (!port.reviseMemory) {
          return { status: "failed", error: "MEMORY_REVISION_UNAVAILABLE" };
        }
        try {
          const parsed = call.input as {
            targetMemoryId: string;
            relation: "supersedes" | "contradicts";
            replacementContent?: string;
            memoryTier?: CognitionMemoryTier;
            reason?: string;
          };
          const outcome = await port.reviseMemory(parsed, signal);
          if (!outcome.accepted) {
            return { status: "failed", error: outcome.reason ?? "MEMORY_REVISION_REJECTED" };
          }
          return { status: "verified", value: outcome };
        } catch (error) {
          if (signal.aborted) throw error;
          return { status: "failed", error: error instanceof Error ? error.message : String(error) };
        }
      },
      project: (value) => value
    },
    ...(port.spawnBackgroundSubagent
      ? ([
          {
            name: "agent.spawn_background_subagent",
            description:
              "Launch an asynchronous background subagent under an attenuated ScopedExtensionView with a mailbox.",
            capabilityRisk: options.subagentCapabilityRisk ?? "low_read_and_scoped_write",
            inputSchema: subagentInputSchema,
            resultSchema: passthroughResultSchema,
            execute(call, _signal, context) {
              if (!context?.scope) return { status: "failed" as const, error: "SUBAGENT_SCOPE_REQUIRED" };
              try {
                const rec = port.spawnBackgroundSubagent!(call.input as SubagentDelegationParams, context);
                return { status: "verified" as const, value: rec };
              } catch (error) {
                return {
                  status: "failed" as const,
                  error: error instanceof Error ? error.message : String(error)
                };
              }
            },
            project: (value: unknown) => value
          }
        ] satisfies AgentToolDefinition[])
      : []),
    ...(port.listBackgroundSubagents
      ? ([
          {
            name: "agent.check_subagents",
            description: "Inspect status and mailbox messages of spawned background subagents.",
            capabilityRisk: "read_only_safe",
            concurrencySafe: true,
            inputSchema: {
              jsonSchema: {
                type: "object",
                properties: {
                  subagentId: { type: "string" }
                },
                additionalProperties: false
              },
              parse(raw: unknown) {
                const obj = raw === undefined || raw === null ? {} : expectRecord(raw, "agent.check_subagents");
                return {
                  ...(typeof obj.subagentId === "string" && obj.subagentId.trim() ? { subagentId: obj.subagentId.trim() } : {})
                };
              }
            },
            resultSchema: passthroughResultSchema,
            execute(call, _signal, context) {
              if (!context?.scope) return { status: "failed" as const, error: "SUBAGENT_SCOPE_REQUIRED" };
              const { subagentId } = call.input as { subagentId?: string };
              const all = port.listBackgroundSubagents!(context.scope);
              const subagents = subagentId ? all.filter(item => item.subagentId === subagentId) : all;
              return { status: "verified" as const, value: { count: subagents.length, subagents } };
            },
            project: (value: unknown) => value
          }
        ] satisfies AgentToolDefinition[])
      : []),
    ...(port.sendSubagentMessage ? [subagentMutationTool(
      "agent.send_subagent_message", "Queue a message for the next model request of this session's subagent.", true,
      (scope, subagentId, message, context) => port.sendSubagentMessage!(scope, subagentId, message!, context)
    )] : []),
    ...(port.cancelBackgroundSubagent ? [subagentMutationTool(
      "agent.cancel_subagent", "Cancel a running background subagent owned by this session.", false,
      (scope, subagentId) => port.cancelBackgroundSubagent!(scope, subagentId)
    )] : [])
  ];
}

function subagentMutationTool(
  name: string,
  description: string,
  requiresMessage: boolean,
  mutate: (scope: AgentToolScope, subagentId: string, message: string | undefined, context: AgentToolExecutionContext) => BackgroundSubagentRecord
): AgentToolDefinition {
  return {
    name,
    description,
    capabilityRisk: "low_read_and_scoped_write",
    inputSchema: {
      jsonSchema: {
        type: "object",
        required: requiresMessage ? ["subagentId", "message"] : ["subagentId"],
        properties: {
          subagentId: { type: "string", minLength: 1 },
          ...(requiresMessage ? { message: { type: "string", minLength: 1, maxLength: 4096 } } : {})
        },
        additionalProperties: false
      },
      parse(raw: unknown) {
        const { subagentId, message } = expectRecord(raw, name);
        if (typeof subagentId !== "string" || !subagentId.trim()) throw new TypeError("A subagent ID is required");
        if (requiresMessage && (typeof message !== "string" || !message.trim() || message.length > 4096)) {
          throw new TypeError("Invalid subagent message");
        }
        return { subagentId, message };
      }
    },
    resultSchema: passthroughResultSchema,
    execute(call, signal, context) {
      signal.throwIfAborted();
      if (!context?.scope) return { status: "failed", error: "SUBAGENT_SCOPE_REQUIRED" };
      const { subagentId, message } = call.input as { subagentId: string; message?: string };
      try {
        return { status: "verified", value: mutate(context.scope, subagentId, message, context) };
      } catch (error) {
        return { status: "failed", error: error instanceof Error ? error.message : String(error) };
      }
    },
    project: value => value
  };
}

/**
 * Non-mutating ExtensionHostView overlay that exposes replaceable L1 intrinsic agent tools
 * without polluting or colliding on a shared ExtensionCoreHost. Any external `agent.tool_provider@1`
 * contributing a tool with the same name automatically overrides the intrinsic default.
 */
export class IntrinsicToolsHostOverlay implements ExtensionHostView {
  private cachedKey = "";
  private cachedEntry?: FacetRegistration<AgentToolProvider>;

  constructor(
    private readonly base: ExtensionHostView,
    private readonly isEnabled: () => boolean,
    private readonly intrinsicTools: readonly AgentToolDefinition[]
  ) {}

  listPackages(): ExtensionPackageState[] {
    return this.base.listPackages();
  }

  getPackage(id: string): ExtensionPackageState | undefined {
    return this.base.getPackage(id);
  }

  listFacets<T>(point: FacetPoint<T>): readonly FacetRegistration<T>[] {
    const baseEntries = this.base.listFacets(point);
    if (!this.isEnabled() || point.id !== agentToolProviderFacet.id || point.version !== agentToolProviderFacet.version) {
      return baseEntries;
    }
    const overriddenNames = new Set<string>();
    for (const entry of baseEntries as readonly FacetRegistration<AgentToolProvider>[]) {
      for (const tool of entry.implementation.tools) {
        overriddenNames.add(tool.name);
      }
    }
    const activeTools = this.intrinsicTools.filter((tool) => !overriddenNames.has(tool.name));
    if (activeTools.length === 0) return baseEntries;

    const key = activeTools.map((t) => t.name).join(",");
    if (!this.cachedEntry || this.cachedKey !== key) {
      this.cachedKey = key;
      this.cachedEntry = Object.freeze({
        packageId: INTRINSIC_TOOLS_PACKAGE_ID,
        facetId: agentToolProviderFacet.id,
        generation: 1,
        implementation: { tools: activeTools }
      });
    }
    return [...baseEntries, this.cachedEntry as unknown as FacetRegistration<T>];
  }

  invokeFacet<T, R>(entry: FacetRegistration<T>, invoke: (implementation: T) => R): R | undefined {
    if (entry.packageId === INTRINSIC_TOOLS_PACKAGE_ID) {
      return this.isEnabled() ? invoke(entry.implementation) : undefined;
    }
    return this.base.invokeFacet(entry, invoke);
  }

  async invokeFacetAsync<T, R>(
    entry: FacetRegistration<T>,
    invoke: (implementation: T) => R | Promise<R>
  ): Promise<R | undefined> {
    if (entry.packageId === INTRINSIC_TOOLS_PACKAGE_ID) {
      return this.isEnabled() ? await invoke(entry.implementation) : undefined;
    }
    return this.base.invokeFacetAsync(entry, invoke);
  }

  leaseFacet<T>(entry: FacetRegistration<T>): { signal: AbortSignal; dispose(): void } {
    if (entry.packageId === INTRINSIC_TOOLS_PACKAGE_ID) {
      const controller = new AbortController();
      return { signal: controller.signal, dispose() {} };
    }
    return this.base.leaseFacet(entry);
  }

  bindService<I, O>(
    contract: ServiceContract<I, O>,
    providerPackageId: string,
    audience?: AudienceScope
  ): (input: I, signal?: AbortSignal) => Promise<O> {
    return this.base.bindService(contract, providerPackageId, audience);
  }

  listKits(): readonly ActiveKitSnapshot[] {
    return this.base.listKits();
  }

  invokeKit<TInput = unknown, TOutput = unknown>(
    kitId: string,
    version: number,
    input: TInput,
    options?: { audience?: AudienceScope; signal?: AbortSignal; providerPackageId?: string }
  ): Promise<TOutput> {
    return this.base.invokeKit(kitId, version, input, options);
  }

  listDynamicContracts(
    kind?: DynamicContractKind,
    options?: DynamicContractQueryOptions
  ): readonly DynamicContractSnapshot[] {
    return this.base.listDynamicContracts(kind, options);
  }

  getDynamicContract(
    kind: DynamicContractKind,
    namespace: string,
    name: string,
    version: number,
    options?: DynamicContractQueryOptions
  ): DynamicContractSnapshot | undefined {
    return this.base.getDynamicContract(kind, namespace, name, version, options);
  }

  validateDynamicContractPayload<T = unknown>(
    kind: DynamicContractKind,
    namespace: string,
    name: string,
    version: number,
    payload: unknown,
    options?: DynamicContractValidationOptions
  ): T {
    return this.base.validateDynamicContractPayload(kind, namespace, name, version, payload, options);
  }

  coerceDynamicContractPayload<T = unknown>(
    kind: DynamicContractKind,
    namespace: string,
    name: string,
    fromVersion: number,
    toVersion: number,
    payload: unknown
  ): T {
    return this.base.coerceDynamicContractPayload(kind, namespace, name, fromVersion, toVersion, payload);
  }

  bridgeDynamicContractPayload<T = unknown>(
    from: DynamicContractCoordinates,
    to: DynamicContractCoordinates,
    payload: unknown,
    options?: DynamicContractValidationOptions
  ): T {
    return this.base.bridgeDynamicContractPayload(from, to, payload, options);
  }

  allowsReadDomain(id: string, domain: StateDomain): boolean {
    return this.base.allowsReadDomain(id, domain);
  }

  allowsProposeDomain(id: string, domain: StateDomain): boolean {
    return this.base.allowsProposeDomain(id, domain);
  }

  allowsAudienceScope(id: string, audience: AudienceScope, facet?: string): boolean {
    if (id === INTRINSIC_TOOLS_PACKAGE_ID) {
      return this.isEnabled() && (facet === undefined || facet === agentToolProviderFacet.id);
    }
    return this.base.allowsAudienceScope(id, audience, facet);
  }

  allowsNetworkAccess(id: string): boolean {
    if (id === INTRINSIC_TOOLS_PACKAGE_ID) return false;
    return this.base.allowsNetworkAccess(id);
  }

  createScopedView(policy: ScopedExtensionPolicy): ExtensionHostView {
    const base = this.base.createScopedView(policy);
    const includes = (values: ScopedExtensionPolicy["allowedPackages"]) => values && [...values].includes(INTRINSIC_TOOLS_PACKAGE_ID);
    return new IntrinsicToolsHostOverlay(base, () =>
      this.isEnabled() && !includes(policy.deniedPackages) && (!policy.allowedPackages || includes(policy.allowedPackages) === true),
      this.intrinsicTools);
  }
}
