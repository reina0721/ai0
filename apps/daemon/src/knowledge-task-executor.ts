import { taskExecutorContract, type ExtensionCoreHost } from "@kernelbrand/sdk";
import { readInstanceProfileConfig, type SubAgentEntry } from "@kernelbrand/storage";
import { z } from "zod";
import type { KernelBrandDaemonRuntime } from "./daemon-runtime.js";
import { allowedCollections, profileMounts, searchKnowledge } from "./knowledge-service.js";
import type { StudioTaskActionPolicy } from "./task-executors.js";

export const knowledgeExecutor = { owner: "host.knowledge", name: "search", version: 1, provider: "host.knowledge" } as const;

export const knowledgeSearchTool = "rag.search_docs";

export function isKnowledgeExecutor(ref: SubAgentEntry["executor"]): boolean {
  return ref?.owner === knowledgeExecutor.owner && ref.name === knowledgeExecutor.name &&
    ref.version === knowledgeExecutor.version && ref.provider === knowledgeExecutor.provider;
}

const knowledgeSearchEvidence = z.object({
  query: z.string(),
  chunk_ids: z.array(z.string().refine((id) => id.trim().length > 0))
});

export function mountKnowledgeTaskExecutor(host: ExtensionCoreHost, runtime: KernelBrandDaemonRuntime) {
  const ref = knowledgeExecutor;
  const contract = taskExecutorContract(ref);
  host.mountPackage({
    manifest: {
      extension_id: ref.owner,
      display_name: "知识库检索",
      version: "1",
      author: "kernelbrand",
      manifest_version: "2.0.0",
      carrier_kind: "native_code_plugin",
      facets: [],
      permissions: {
        read_blackboard_domains: [],
        propose_mutation_domains: [],
        max_audience_scope: "only_owner",
        network_access: false
      },
      services: { defines: [ref], provides: [ref] }
    },
    activate(scope) {
      scope.defineService(contract);
      scope.provideService(contract, async ({ title, allowedTools }, signal) => {
        if (!allowedTools.includes(knowledgeSearchTool)) throw new Error("Knowledge retrieval permission denied");
        const { instanceDir, hostDir, archiveSignal } = runtime;
        const storage = runtime.storage;
        const requestSignal = signal ? AbortSignal.any([signal, archiveSignal]) : archiveSignal;
        const config = readInstanceProfileConfig(instanceDir);
        const allowed = () => {
          requestSignal.throwIfAborted();
          const current = readInstanceProfileConfig(instanceDir);
          const profile = current.profiles.find((entry) => entry.id === current.defaultProfileId);
          return allowedCollections(storage, profile ? profileMounts(storage, profile) : [], "only_owner", true);
        };
        const result = await searchKnowledge({ instanceDir, hostDir }, storage, title, allowed(), requestSignal, allowed);
        const visible = new Set(allowed());
        const hits = result.results.filter(hit => visible.has(hit.collectionId) &&
          hit.score >= config.capabilities.knowledge.honestForgetThreshold);
        return {
          summary: "知识库检索完成，返回 " + hits.length + " 个片段",
          evidence: { query: title, chunk_ids: hits.map((hit) => hit.chunkId) }
        };
      });
    }
  });
}

export const knowledgeSearchPrompt = `此次任务需要调用 ${knowledgeSearchTool}，参数为空对象。`;

export function knowledgeTaskActionPolicy(toolLoop: boolean): StudioTaskActionPolicy {
  return {
    toolName: toolLoop ? knowledgeSearchTool : undefined,
    description: "按本次任务批准的查询词检索知识库，返回匹配片段。",
    capabilityRisk: "read_only_safe",
    validateReceipt(result, input) {
      const evidence = knowledgeSearchEvidence.parse(result.evidence);
      if (evidence.query !== input.title) throw new Error("TASK_RECEIPT_QUERY_MISMATCH");
      result.evidence = evidence;
      result.summary = `检索完成，${evidence.chunk_ids.length} 个片段`;
    }
  };
}

export function knowledgeReceiptMatchesQuery(receipt: Record<string, unknown>, query: unknown): boolean {
  const parsed = knowledgeSearchEvidence.safeParse(receipt);
  return parsed.success && parsed.data.query === query;
}

export function projectKnowledgeTaskReceipt(receipt: Record<string, unknown>) {
  const parsed = knowledgeSearchEvidence.safeParse(receipt);
  if (parsed.success && typeof receipt.call_id === "string") {
    return { query: parsed.data.query, chunkIds: parsed.data.chunk_ids, callId: receipt.call_id };
  }
}
