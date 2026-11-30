import { cognitionMemoryProviderFacet, type ExtensionCoreHost } from "@kernelbrand/sdk";
import { type HybridMemoryRetriever } from "@kernelbrand/storage";
import type { VirtualClock } from "@kernelbrand/cognition-core";
import { type CognitionMemoryTier } from "@kernelbrand/protocol";

function normalizeMemoryTier(tier: string): CognitionMemoryTier {
  if (
    tier === "episodic_trace" ||
    tier === "perceptual_hypothesis" ||
    tier === "non_literal_frame" ||
    tier === "semantic_fact"
  ) {
    return tier;
  }
  return "episodic_trace";
}

export function mountInstanceMemoryProvider(
  host: ExtensionCoreHost,
  getRetriever: () => HybridMemoryRetriever,
  clock: VirtualClock
) {
  if (host.getPackage("host.instance-memory")) return;
  host.mountPackage({
    manifest: {
      extension_id: "host.instance-memory",
      display_name: "实例混合记忆检索提供方",
      version: "1.0.0",
      author: "kernelbrand",
      manifest_version: "2.0.0",
      carrier_kind: "native_code_plugin",
      facets: ["cognition.memory_provider"],
      permissions: {
        read_blackboard_domains: ["D3_MEMORY_PROJECTION"],
        propose_mutation_domains: [],
        max_audience_scope: "public_all",
        network_access: false
      }
    },
    activate(scope) {
      scope.contributeFacet(cognitionMemoryProviderFacet, {
        priority: 0,
        retrieve(query) {
          const result = getRetriever().retrieve({
            query_text: query.query,
            audience_scope: query.audienceScope,
            principal_trust: query.audienceScope === "only_owner" ? "owner_verified" : "stranger",
            current_virtual_ts: clock.nowMs()
          });
          return result.recalled_memories
            .map((mem) => ({
              memoryId: mem.memory_id,
              content: mem.content_text,
              memoryTier: normalizeMemoryTier(mem.memory_tier),
              audienceScope: mem.visibility_scope,
              createdAtMs: clock.nowMs(),
              score: mem.score
            }))
            .filter((item) => !query.tiers?.length || query.tiers.includes(item.memoryTier))
            .slice(0, query.limit ?? 8);
        }
      });
    }
  });
}
